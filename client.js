/**
 * Stop tail-following once the current turn's final answer fills one screen.
 *
 * The Harness Chat view keeps the conversation scroller pinned to the floor
 * while a reply grows: every content resize re-issues the bottom jump, and it
 * only lets go once a later sample finds the reader away from that floor. A
 * single wheel intent is therefore not a stable landing by itself, because the
 * next bottom jump cancels it. This plugin owns the landing instead: when the
 * answer row reaches the top margin it dispatches one wheel intent (which
 * cancels a running animated bottom jump) and then holds the answer's first line
 * at a fixed distance below the top edge, re-applying that anchor every frame
 * until the Harness has released its follow. Reader input ends the hold.
 *
 * The same rule is re-applied when a Session that was left while still
 * tail-following is shown again. The Harness has no saved reading position for
 * such a Session, so it lands on the floor again; the answer may have grown
 * past one screen while the view was away. In that case the plugin puts the
 * answer's first line back near the top edge instead of leaving the reader at
 * the bottom. A Session left with a saved reading position keeps the
 * Harness's restored position, and the first visit to a Session in this page
 * lifetime is never repositioned.
 */
window.__ModuleLoader__.load({
  id: 'dsh-follow-until-screen',
  factory() {
    const PORT_SELECTOR = '[data-conversation-scroll]'
    const SESSION_SELECTOR = '[data-conversation-session]'
    const FLOW_SELECTOR = '[data-chat-flow]'
    const ANSWER_PART_SELECTOR = '[data-chat-flow-kind="assistant-step"][data-chat-group-part="response"]'
    const ASSISTANT_SELECTOR = '[data-chat-flow-kind="assistant-step"]'
    const RUNNING_SELECTOR = '[data-chat-running]'
    const FOLLOW_ATTR = 'data-chat-following-tail'
    const TURN_ATTR = 'data-chat-turn'
    /** The answer's first line rests this far below the scrollport's top edge. */
    const TOP_MARGIN_PX = 24
    /** The Harness treats the last 25px above the floor as still at the bottom. */
    const BOTTOM_BAND_PX = 25
    /** Keep the anchor clear of that band so the Harness can release follow. */
    const BOTTOM_CLEARANCE_PX = BOTTOM_BAND_PX + 16
    /** Keep frame timing while a reply is still growing after the turn closes. */
    const GROWTH_WINDOW_MS = 2000
    const IDLE_POLL_MS = 400
    /** A wheel intent with a negative deltaY cancels an in-flight bottom jump. */
    const RELEASE_DELTA_Y = -120
    /** How long a returned view may ask for its answer top. */
    const ARRIVAL_WINDOW_MS = 6000
    /** How long to keep re-applying the top after the Harness repairs its floor. */
    const ARRIVAL_CONFIRM_MS = 1500
    /** Undisturbed frames that end a hold once follow is released. */
    const SETTLE_FRAMES = 2
    /** Safety valve: never keep holding the scroll longer than this. */
    const HOLD_MAX_MS = 5 * 60 * 1000
    /** Reader input that means the person is choosing a position themselves. */
    const INTENT_TYPES = ['wheel', 'touchstart', 'pointerdown', 'keydown']
    const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])

    function install() {
      if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}

      const released = new WeakSet()
      const tracked = new WeakMap()
      /** Per-port hint that the view just became visible again. */
      const arrivals = new WeakMap()
      /** Whether each Session was still tail-following when it was last visible. */
      const departures = new Map()
      const visiblePorts = new WeakMap()
      /** Chat flow element last seen in each resident scrollport. */
      const flows = new WeakMap()
      /** The anchored answer top currently held in a resident scrollport. */
      const holds = new WeakMap()
      let handle = 0
      let handleIsFrame = false
      let disposed = false
      let lastGrowthAt = 0

      const now = () => performance.now()

      /** Latest loaded turn in this flow, read from the tail of the DOM order. */
      function latestTurn(flow) {
        const rows = flow.querySelectorAll(`[${TURN_ATTR}]`)
        for (let index = rows.length - 1; index >= 0; index -= 1) {
          const raw = rows[index].getAttribute(TURN_ATTR)
          if (raw === null) continue
          const value = Number(raw)
          if (Number.isFinite(value)) return value
        }
        return Number.NEGATIVE_INFINITY
      }

      function visible(row) {
        return !row.hidden
          && !row.hasAttribute('data-turn-process-hidden')
          && row.getClientRects().length > 0
      }

      function shown(element) {
        return element.getClientRects().length > 0 && element.getBoundingClientRect().height > 0.5
      }

      function turnOf(row) {
        const raw = row.getAttribute(TURN_ATTR)
        if (raw === null) return Number.NaN
        return Number(raw)
      }

      /** Whether the Harness still pins the view to the floor. */
      function followingTail(port) {
        return port.querySelector(`[${FOLLOW_ATTR}]`) !== null
      }

      /**
       * Whether a visible Turn is running. Since 0.4 the status also stays
       * mounted, marked data-holding, while the closed Turn's actions replace it.
       */
      function runningNow() {
        for (const node of document.querySelectorAll(RUNNING_SELECTOR)) {
          if (node.hasAttribute('data-holding')) continue
          if (node.getClientRects().length > 0) return true
        }
        return false
      }

      /**
       * The final answer row of the given turn. On 0.2.x the assistant step is
       * split into reasoning and response rows; only the response row contains
       * the answer. Older layouts have a single assistant row, where the Think
       * block is the only part to exclude.
       */
      function answerRow(flow, turn) {
        const rows = flow.querySelectorAll(ANSWER_PART_SELECTOR)
        for (let index = rows.length - 1; index >= 0; index -= 1) {
          const row = rows[index]
          if (turnOf(row) !== turn) continue
          if (visible(row)) return row
        }
        if (rows.length > 0) return null
        const assistantRows = flow.querySelectorAll(ASSISTANT_SELECTOR)
        for (let index = assistantRows.length - 1; index >= 0; index -= 1) {
          const row = assistantRows[index]
          if (turnOf(row) !== turn) continue
          if (row.querySelector('[data-variant="think"]') !== null) continue
          if (visible(row)) return row
        }
        return null
      }

      function dispatchReaderIntent(port) {
        if (typeof WheelEvent !== 'function') return false
        port.dispatchEvent(new WheelEvent('wheel', {
          deltaY: RELEASE_DELTA_Y,
          bubbles: false,
          cancelable: false,
          composed: false,
        }))
        return true
      }

      /**
       * Write a scroll position without letting a CSS scroll animation take
       * over; the Harness lands its own jumps the same way.
       */
      function moveTo(port, top) {
        if (Math.abs(port.scrollTop - top) <= 0.5) return false
        if (typeof port.scrollTo === 'function') {
          try {
            port.scrollTo({ top, behavior: 'instant' })
            return true
          } catch {
            // Older scrollTo implementations reject the options object.
          }
        }
        port.scrollTop = top
        return true
      }

      /** The scroll position that puts the answer's first line at the anchor. */
      function anchorTop(port, row) {
        const rect = row.getBoundingClientRect()
        const portRect = port.getBoundingClientRect()
        const max = Math.max(0, port.scrollHeight - port.clientHeight)
        const limit = Math.max(0, max - BOTTOM_CLEARANCE_PX)
        const wanted = port.scrollTop + (rect.top - portRect.top) - TOP_MARGIN_PX
        return Math.max(0, Math.min(limit, wanted))
      }

      /** Put the answer's first line back on the anchor. */
      function holdAnchor(port, row) {
        moveTo(port, anchorTop(port, row))
      }

      /** Hold the anchor until the Harness lets go of its floor. */
      function startHold(port, row) {
        const hold = holds.get(port)
        if (hold !== undefined && hold.row === row) {
          holdAnchor(port, row)
          return hold
        }
        const next = { row, at: now(), still: 0 }
        holds.set(port, next)
        holdAnchor(port, row)
        return next
      }

      function stopHold(port) {
        holds.delete(port)
      }

      /** @returns whether this port still needs frame-level timing. */
      function checkHold(port, row) {
        const hold = holds.get(port)
        if (hold === undefined) return false
        if (hold.row !== row || !visible(row) || now() - hold.at > HOLD_MAX_MS) {
          stopHold(port)
          return false
        }
        if (moveTo(port, anchorTop(port, row))) hold.still = 0
        else hold.still += 1
        if (!followingTail(port) && hold.still >= SETTLE_FRAMES) {
          stopHold(port)
          return false
        }
        return true
      }

      /** Remember whether this Session was still following when it was last shown. */
      function rememberDeparture(port) {
        const root = port.closest(SESSION_SELECTOR)
        if (root === null) return
        const sessionId = root.getAttribute('data-conversation-session')
        if (sessionId === null) return
        departures.set(sessionId, { following: followingTail(port) })
      }

      /**
       * Note a view that just became visible again, or whose Chat flow was
       * replaced inside the resident conversation scrollport. A Session seen
       * before in this page lifetime can be told apart from a first visit, so
       * only a real return re-applies the one-screen rule.
       */
      function noteMount(port, shownNow, flow) {
        const wasVisible = visiblePorts.get(port)
        const previousFlow = flows.get(port)
        const remounted = shownNow && flow !== null && flow !== previousFlow
        if (remounted) stopHold(port)
        if (shownNow && (remounted || wasVisible !== true)) {
          const root = port.closest(SESSION_SELECTOR)
          const sessionId = root === null ? null : root.getAttribute('data-conversation-session')
          const departure = sessionId === null ? undefined : departures.get(sessionId)
          arrivals.set(port, {
            at: now(),
            armed: departure !== undefined && departure.following,
            done: false,
            alignedAt: 0,
            turn: undefined,
          })
        }
        if (shownNow && flow !== null) flows.set(port, flow)
        visiblePorts.set(port, shownNow)
      }

      /** Re-apply the answer top while a returned view still sits on the floor. */
      function checkArrival(port, turn, row, rect, portRect) {
        const arrival = arrivals.get(port)
        if (arrival === undefined || arrival.done || !arrival.armed) return false
        if (!followingTail(port) || now() - arrival.at > ARRIVAL_WINDOW_MS) {
          arrival.done = true
          return false
        }
        if (arrival.alignedAt !== 0) {
          if (arrival.turn !== turn || now() - arrival.alignedAt > ARRIVAL_CONFIRM_MS) {
            arrival.done = true
            return false
          }
          return false
        }
        if (rect.top >= portRect.top - 0.5) return false
        dispatchReaderIntent(port)
        released.add(row)
        arrival.turn = turn
        arrival.alignedAt = now()
        startHold(port, row)
        return true
      }

      /** @returns whether this port still needs frame-level timing. */
      function checkPort(port, running) {
        const flow = port.querySelector(FLOW_SELECTOR)
        if (flow === null) return false
        const turn = latestTurn(flow)
        if (!Number.isFinite(turn)) return false
        const row = answerRow(flow, turn)
        if (row === null) return false

        if (checkHold(port, row)) return true

        const rect = row.getBoundingClientRect()
        const portRect = port.getBoundingClientRect()
        if (checkArrival(port, turn, row, rect, portRect)) return true

        // A released answer keeps its landing; later growth only scrolls down.
        if (released.has(row)) return false

        const filled = rect.top <= portRect.top + TOP_MARGIN_PX

        let state = tracked.get(row)
        if (state === undefined) {
          state = { armed: false, height: rect.height, grewAt: 0 }
          tracked.set(row, state)
        } else if (Math.abs(rect.height - state.height) > 0.5) {
          state.height = rect.height
          state.grewAt = now()
          lastGrowthAt = state.grewAt
        }

        const active = running || now() - state.grewAt < GROWTH_WINDOW_MS
        if (!state.armed) {
          if (!active) return false
          state.armed = true
        } else if (!active) {
          return false
        }
        if (!filled) return true
        released.add(row)
        // No follow, no landing: the reader already owns the position.
        if (!followingTail(port)) return false
        dispatchReaderIntent(port)
        startHold(port, row)
        return true
      }

      /** Reader input means the person picked a position; stop re-applying ours. */
      function readerTookOver(event) {
        if (event.isTrusted !== true) return
        const target = event.target
        if (target === null || target === undefined || typeof target.closest !== 'function') return
        // Typing in the composer is not a scroll intent; the Harness ignores
        // those events too, so a reply keeps its landing while the next prompt
        // is written.
        if ((event.type === 'keydown' || event.type === 'pointerdown')
          && target.closest('[data-composer-seat]') !== null) return
        if (event.type === 'keydown' && !SCROLL_KEYS.has(event.key)) return
        const port = target.closest(PORT_SELECTOR)
        if (port === null) return
        const arrival = arrivals.get(port)
        if (arrival !== undefined) arrival.done = true
        stopHold(port)
      }

      function scan() {
        const running = runningNow()
        let wanted = false
        for (const port of document.querySelectorAll(PORT_SELECTOR)) {
          const shownNow = shown(port)
          const flow = shownNow ? port.querySelector(FLOW_SELECTOR) : null
          noteMount(port, shownNow, flow)
          if (!shownNow) {
            stopHold(port)
            continue
          }
          if (checkPort(port, running)) wanted = true
          rememberDeparture(port)
        }
        return running || wanted || now() - lastGrowthAt < GROWTH_WINDOW_MS
      }

      function cancel() {
        if (handle === 0) return
        if (handleIsFrame) window.cancelAnimationFrame(handle)
        else window.clearTimeout(handle)
        handle = 0
      }

      function schedule(frames) {
        if (disposed) return
        if (handle !== 0 && frames === handleIsFrame) return
        cancel()
        handleIsFrame = frames
        handle = frames
          ? window.requestAnimationFrame(tick)
          : window.setTimeout(tick, IDLE_POLL_MS)
      }

      function tick() {
        handle = 0
        if (disposed) return
        schedule(scan())
      }

      for (const type of INTENT_TYPES) {
        document.addEventListener(type, readerTookOver, { capture: true, passive: true })
      }

      schedule(true)
      return () => {
        disposed = true
        cancel()
        for (const type of INTENT_TYPES) {
          document.removeEventListener(type, readerTookOver, { capture: true })
        }
      }
    }

    return {
      inject: [],
      apply(ctx) {
        if (typeof ctx.effect === 'function') ctx.effect(() => install())
        else install()
      },
    }
  },
})
