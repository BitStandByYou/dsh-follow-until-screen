/**
 * Headless smoke test for the follow-until-screen decision logic.
 *
 * It mocks only the DOM surface the client module touches, drives the
 * scheduler frame by frame, and asserts the landing the plugin holds. The mock
 * links an answer row's screen position to its scrollport, so a Harness bottom
 * jump really moves the row. Run with:
 *   node test/smoke.mjs
 */
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientPath = path.resolve(here, '..', 'client.js')

class FakeElement {
  constructor(attributes = {}, scroller = null) {
    this.attributes = { ...attributes }
    this.children = []
    this.parent = null
    this.hidden = false
    this.scroller = scroller
    this.rectTop = 0
    this.docTop = 0
    this.height = 0
    this.scrollTop = 0
    this.scrollHeight = 0
    this.clientHeight = 0
    this.events = []
    this.scrollCalls = []
  }

  append(child) {
    child.parent = this
    if (child.scroller === null) {
      child.scroller = this.scroller ?? (this.matches('[data-conversation-scroll]') ? this : null)
    }
    this.children.push(child)
    return child
  }

  remove(child) {
    const index = this.children.indexOf(child)
    if (index !== -1) this.children.splice(index, 1)
    child.parent = null
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name)
      ? this.attributes[name]
      : null
  }

  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name)
  }

  getClientRects() {
    return this.hidden ? [] : [{}]
  }

  getBoundingClientRect() {
    if (this.scroller !== null && this.scroller !== this) {
      return { top: this.docTop - this.scroller.scrollTop + this.scroller.rectTop, height: this.height }
    }
    return { top: this.rectTop, height: this.height }
  }

  scrollTo(options) {
    this.scrollCalls.push(options.top)
    this.scrollTop = options.top
  }

  dispatchEvent(event) {
    this.events.push(event)
    return true
  }

  matches(selector) {
    const parts = [...selector.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)]
    if (parts.length === 0) return false
    return parts.every(([, name, value]) => {
      const actual = this.getAttribute(name)
      if (actual === null) return false
      return value === undefined || actual === value
    })
  }

  querySelectorAll(selector) {
    const found = []
    const walk = (element) => {
      for (const child of element.children) {
        if (child.matches(selector)) found.push(child)
        walk(child)
      }
    }
    walk(this)
    return found
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null
  }

  closest(selector) {
    let node = this
    while (node !== null) {
      if (node.matches(selector)) return node
      node = node.parent
    }
    return null
  }
}

// --- clock -----------------------------------------------------------------
let clock = 0
globalThis.performance = { now: () => clock }

// --- scheduler -------------------------------------------------------------
let nextId = 1
const frameQueue = new Map()
const timerQueue = new Map()
let loaded = null

globalThis.window = {
  __ModuleLoader__: {
    load(module) {
      loaded = module.factory()
    },
  },
  requestAnimationFrame(callback) {
    const id = nextId++
    frameQueue.set(id, callback)
    return id
  },
  cancelAnimationFrame(id) {
    frameQueue.delete(id)
  },
  setTimeout(callback) {
    const id = nextId++
    timerQueue.set(id, callback)
    return id
  },
  clearTimeout(id) {
    timerQueue.delete(id)
  },
}

// --- DOM -------------------------------------------------------------------
const documentRoot = new FakeElement()
const documentListeners = new Map()

globalThis.document = {
  querySelector: (selector) => documentRoot.querySelector(selector),
  querySelectorAll: (selector) => documentRoot.querySelectorAll(selector),
  addEventListener(type, listener) {
    const listeners = documentListeners.get(type) ?? []
    listeners.push(listener)
    documentListeners.set(type, listeners)
  },
  removeEventListener(type, listener) {
    const listeners = documentListeners.get(type)
    if (listeners === undefined) return
    const index = listeners.indexOf(listener)
    if (index !== -1) listeners.splice(index, 1)
  },
}

/** Deliver a reader intent the way a real user event reaches the page. */
function readerIntent(target, overrides = {}) {
  const event = { type: 'wheel', isTrusted: true, target, ...overrides }
  for (const listener of documentListeners.get(event.type) ?? []) listener(event)
}

globalThis.WheelEvent = class WheelEvent {
  constructor(type, init = {}) {
    this.type = type
    this.deltaY = init.deltaY
    this.bubbles = init.bubbles
  }
}

function mountConversation(parent = documentRoot, sessionId = 'session-main') {
  const root = parent.append(new FakeElement({ 'data-conversation-session': sessionId }))
  const port = root.append(new FakeElement({ 'data-conversation-scroll': '' }))
  port.rectTop = 0
  port.height = 800
  port.clientHeight = 800
  const flow = port.append(new FakeElement({ 'data-chat-flow': '' }))
  return { root, port, flow }
}

function markFollowing(port) {
  return port.append(new FakeElement({ 'data-chat-following-tail': '' }))
}

function unmarkFollowing(port) {
  const mark = port.querySelector('[data-chat-following-tail]')
  if (mark !== null) port.remove(mark)
}

function addUserRow(flow, turn) {
  return flow.append(new FakeElement({
    'data-chat-flow-kind': 'user',
    'data-chat-turn': String(turn),
  }))
}

function addResponseRow(flow, port, turn, docTop, height) {
  const row = flow.append(new FakeElement({
    'data-chat-flow-kind': 'assistant-step',
    'data-chat-group-part': 'response',
    'data-chat-turn': String(turn),
  }))
  row.docTop = docTop
  row.height = height
  row.scroller = port
  return row
}

function addReasoningRow(flow, port, turn, docTop, height) {
  const row = flow.append(new FakeElement({
    'data-chat-flow-kind': 'assistant-step',
    'data-chat-group-part': 'reasoning',
    'data-chat-turn': String(turn),
  }))
  row.docTop = docTop
  row.height = height
  row.scroller = port
  row.append(new FakeElement({ 'data-variant': 'think' }))
  return row
}

function addRunning(flow) {
  return flow.append(new FakeElement({ 'data-chat-running': '' }))
}

/** Grow the answer and link the scrollport's content height to it. */
function setAnswer(port, row, height) {
  row.height = height
  port.scrollHeight = row.docTop + height + 16
}

/** What the Harness bottom jump does on every content resize. */
function followFloor(port) {
  port.scrollTop = Math.max(0, port.scrollHeight - port.clientHeight)
}

function screenTop(port, row) {
  return row.getBoundingClientRect().top
}

function flushFrame() {
  const entry = frameQueue.entries().next().value
  if (entry === undefined) return false
  frameQueue.delete(entry[0])
  clock += 16
  entry[1]()
  return true
}

function flushTimers() {
  while (timerQueue.size > 0) {
    const entry = timerQueue.entries().next().value
    timerQueue.delete(entry[0])
    entry[1]()
  }
}

/** Run the next scheduled frame, or the idle poll when the follower went quiet. */
function flushTick() {
  if (flushFrame()) return true
  const entry = timerQueue.entries().next().value
  if (entry === undefined) return false
  timerQueue.delete(entry[0])
  clock += 16
  entry[1]()
  return true
}

function leave(root) {
  documentRoot.remove(root)
}

await import(pathToFileURL(clientPath).href)
assert.ok(loaded !== null, 'client module registered with the loader')

const cleanups = []
const context = {
  effect(callback) {
    const cleanup = callback()
    if (typeof cleanup === 'function') cleanups.push(cleanup)
  },
}
loaded.apply(context)

const { root: mainRoot, port, flow } = mountConversation()
markFollowing(port)
addRunning(flow)

// Turn 1: the answer starts below the fold and grows past one screen.
addUserRow(flow, 1)
const firstAnswer = addResponseRow(flow, port, 1, 3000, 100)
followFloor(port)
for (const height of [300, 500, 700]) {
  setAnswer(port, firstAnswer, height)
  followFloor(port)
  assert.equal(flushFrame(), true, 'the follower keeps a frame scheduled while the answer streams')
  assert.equal(port.events.length, 0, 'the answer is not released before it fills the screen')
}
assert.equal(screenTop(port, firstAnswer), 84, 'the answer top is still below the top edge')
setAnswer(port, firstAnswer, 900)
followFloor(port)
assert.equal(screenTop(port, firstAnswer), -116, 'a growth frame overruns the top edge')
flushFrame()
assert.equal(port.events.length, 1, 'one wheel intent releases tail-following')
assert.equal(screenTop(port, firstAnswer), 24, 'the answer first line lands at the fixed anchor')
assert.equal(port.scrollTop, 2976, 'the landing is independent of the overrun')

// The Harness keeps jumping to the floor while the reply grows. The plugin
// must return to the same anchor after every such jump.
for (const height of [1100, 1300]) {
  setAnswer(port, firstAnswer, height)
  followFloor(port)
  assert.ok(screenTop(port, firstAnswer) < -100, 'the Harness jumped to the floor')
  flushFrame()
  assert.equal(screenTop(port, firstAnswer), 24, 'the anchor survives a Harness bottom jump')
}

// A long stream keeps the same anchor while the Harness keeps jumping back.
for (let index = 0; index < 20; index += 1) {
  setAnswer(port, firstAnswer, 1300 + index * 40)
  followFloor(port)
  flushFrame()
  assert.equal(screenTop(port, firstAnswer), 24, 'a long stream keeps the same anchor')
}
assert.equal(port.events.length, 1, 'the same answer row is released only once')

// Once the Harness releases follow, the landing is final and is left alone.
unmarkFollowing(port)
flushFrame()
flushFrame()
assert.equal(port.scrollTop, 2976, 'the landing stays after the Harness releases follow')
port.scrollTop = 2500
flushFrame()
assert.equal(port.scrollTop, 2500, 'a settled landing is not re-applied')
assert.equal(port.events.length, 1)

// Turn 2: a new turn re-arms and releases at the same anchor.
markFollowing(port)
addUserRow(flow, 2)
const secondAnswer = addResponseRow(flow, port, 2, 5000, 100)
for (const height of [300, 500, 700]) {
  setAnswer(port, secondAnswer, height)
  followFloor(port)
  flushFrame()
}
assert.equal(port.events.length, 1)
setAnswer(port, secondAnswer, 900)
followFloor(port)
flushFrame()
assert.equal(port.events.length, 2, 'a later turn releases again')
assert.equal(screenTop(port, secondAnswer), 24, 'the later turn lands at the same anchor')

// Turn 3: a short answer never reaches the threshold.
addUserRow(flow, 3)
const shortAnswer = addResponseRow(flow, port, 3, 6000, 60)
for (let index = 0; index < 3; index += 1) {
  followFloor(port)
  flushFrame()
}
assert.equal(port.events.length, 2, 'a short answer is not released')

// Turn 4: only a reasoning row exists; it must never count as the answer.
addUserRow(flow, 4)
addReasoningRow(flow, port, 4, 7000, 100)
for (let index = 0; index < 3; index += 1) {
  followFloor(port)
  flushFrame()
}
assert.equal(port.events.length, 2, 'a reasoning row does not trigger the release')

// Turn 5: an old answer row is visible and a new turn is running, but the new
// answer row has not mounted yet. The old row must not be re-released.
addUserRow(flow, 5)
for (let index = 0; index < 2; index += 1) {
  followFloor(port)
  flushFrame()
}
assert.equal(port.events.length, 2, 'the previous turn answer is not used for a new turn')

// Turn 6: the reader owns the scroll. The answer must not be repositioned.
unmarkFollowing(port)
addUserRow(flow, 6)
const thirdAnswer = addResponseRow(flow, port, 6, 8000, 100)
for (const height of [300, 500, 700]) {
  setAnswer(port, thirdAnswer, height)
  followFloor(port)
  flushFrame()
}
setAnswer(port, thirdAnswer, 900)
followFloor(port)
const readerFloor = port.scrollTop
flushFrame()
assert.equal(port.events.length, 2, 'no release when no follow owns the scroll')
assert.equal(port.scrollTop, readerFloor, 'the reader position is left alone')

// Turn 7: a reply that barely fills one screen is clamped above the Harness
// floor band instead of landing arbitrarily close to the bottom.
markFollowing(port)
addUserRow(flow, 7)
const tightAnswer = addResponseRow(flow, port, 7, 10000, 770)
setAnswer(port, tightAnswer, 770)
followFloor(port)
assert.equal(screenTop(port, tightAnswer), 14, 'the tight reply overruns the top edge in one frame')
flushFrame()
assert.equal(port.events.length, 3, 'the tight reply releases too')
assert.equal(screenTop(port, tightAnswer), 55, 'the landing stays clear of the Harness floor band')
unmarkFollowing(port)
flushFrame()
flushFrame()
assert.equal(port.scrollTop, 9945, 'the tight landing stays after release')

// Turn 8: composer typing keeps the landing, a scroll key ends it.
markFollowing(port)
addUserRow(flow, 8)
const heldAnswer = addResponseRow(flow, port, 8, 12000, 100)
const composerSeat = port.append(new FakeElement({ 'data-composer-seat': '' }))
for (const height of [300, 500, 700]) {
  setAnswer(port, heldAnswer, height)
  followFloor(port)
  flushFrame()
}
setAnswer(port, heldAnswer, 900)
followFloor(port)
flushFrame()
assert.equal(port.events.length, 4)
assert.equal(screenTop(port, heldAnswer), 24)
readerIntent(composerSeat, { type: 'keydown', key: 'a' })
followFloor(port)
flushFrame()
assert.equal(screenTop(port, heldAnswer), 24, 'composer typing keeps the anchor held')
readerIntent(heldAnswer, { type: 'keydown', key: 'ArrowUp' })
followFloor(port)
flushFrame()
assert.equal(screenTop(port, heldAnswer), -116, 'a scroll key ends the hold')

// --- returning to a Session that was left while tail-following --------------
// Move past the page-load grace so a freshly tracked row only counts as active
// when the turn is running or its height actually changed.
clock = 20000

function mountReturned(sessionId, answerTop, height = 3000) {
  const mounted = mountConversation(documentRoot, sessionId)
  const { port, flow: answerFlow } = mounted
  port.scrollTop = 2200
  port.scrollHeight = port.clientHeight + port.scrollTop
  markFollowing(port)
  addUserRow(answerFlow, 1)
  const answer = addResponseRow(answerFlow, port, 1, port.scrollTop + answerTop, height)
  return { ...mounted, answer }
}

// Finish with the first conversation so only the return scenarios remain.
leave(mainRoot)

// Turn statuses that hold the slot after a closed Turn are not running.
const holdingMount = mountConversation(documentRoot, 'session-holding')
markFollowing(holdingMount.port)
holdingMount.flow.append(new FakeElement({ 'data-chat-running': '', 'data-holding': '' }))
addUserRow(holdingMount.flow, 1)
const holdingAnswer = addResponseRow(
  holdingMount.flow, holdingMount.port, 1, 4000, 900,
)
setAnswer(holdingMount.port, holdingAnswer, 900)
followFloor(holdingMount.port)
flushTick()
assert.equal(holdingAnswer.getBoundingClientRect().top, -116, 'the holding status leaves the floor pin alone')
assert.equal(holdingMount.port.events.length, 0, 'a holding status does not release the reply')
leave(holdingMount.root)

// A Session opened for the first time in this page lifetime keeps the floor;
// only a real return re-applies the one-screen rule.
const firstVisit = mountReturned('session-returned', -1600)
flushTick()
assert.equal(firstVisit.port.events.length, 0, 'a first visit keeps the Harness floor')
assert.equal(firstVisit.port.scrollTop, 2200, 'a first visit is not repositioned')
leave(firstVisit.root)

const returned = mountReturned('session-returned', -1600)
flushTick()
assert.equal(returned.port.events.length, 1, 'returning to a followed Session releases the floor pin')
assert.equal(returned.port.events[0].type, 'wheel')
assert.ok(returned.port.events[0].deltaY < 0)
assert.equal(returned.port.scrollTop, 2200 - 1600 - 24, 'the answer first line lands at the top edge')

// The Harness may land on the floor again before its sampling releases follow.
returned.port.scrollTop = 2200
flushTick()
assert.equal(returned.port.events.length, 1, 'a repaired floor is re-anchored without another wheel')
assert.equal(returned.port.scrollTop, 2200 - 1600 - 24, 'the answer first line is re-aligned')

// After the release, a deliberate return to the bottom must be left alone.
unmarkFollowing(returned.port)
flushTick()
flushTick()
returned.port.scrollTop = 2200
flushTick()
assert.equal(returned.port.events.length, 1, 'an explicit return to the bottom is not overridden')
assert.equal(returned.port.scrollTop, 2200, 'an explicit return to the bottom is kept')
leave(returned.root)

// A reader interaction during the return window cancels the reposition.
const intentVisit = mountReturned('session-intent', 300)
flushTick()
leave(intentVisit.root)
const intentBack = mountReturned('session-intent', 300)
flushTick()
readerIntent(intentBack.answer)
intentBack.port.scrollTop = 2200
intentBack.answer.docTop = intentBack.port.scrollTop - 1600
flushTick()
assert.equal(intentBack.port.events.length, 0, 'reader input cancels the pending reposition')
assert.equal(intentBack.port.scrollTop, 2200, 'reader input keeps the reader position')
leave(intentBack.root)

// A Session left with a saved reading position keeps the Harness restoration.
const reading = mountReturned('session-reading', -1600)
unmarkFollowing(reading.port)
flushTick()
leave(reading.root)
const readingBack = mountReturned('session-reading', -1600)
flushTick()
assert.equal(readingBack.port.events.length, 0, 'a Session left while reading is not repositioned')
assert.equal(readingBack.port.scrollTop, 2200, 'a restored reading position is kept')
leave(readingBack.root)

// The conversation scrollport is resident; switching Sessions replaces the
// Chat flow inside it, so a fresh flow counts as a return too.
const resident = mountReturned('session-resident', 300)
flushTick()
resident.port.remove(resident.flow)
const replacedFlow = resident.port.append(new FakeElement({ 'data-chat-flow': '' }))
addUserRow(replacedFlow, 1)
addResponseRow(replacedFlow, resident.port, 1, 2200 - 1600, 3000)
resident.port.scrollTop = 2200
flushTick()
assert.equal(resident.port.events.length, 1, 'a replaced Chat flow counts as a return')
assert.equal(resident.port.scrollTop, 2200 - 1600 - 24, 'the replaced flow is aligned to its answer top')
leave(resident.root)

for (const cleanup of cleanups) cleanup()
flushTimers()
assert.equal(frameQueue.size, 0, 'disposing cancels the pending frame')

console.log('follow-until-screen smoke test: OK')
