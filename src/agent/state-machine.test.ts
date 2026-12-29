/**
 * QUACK Phase 3 - Agent State Machine Tests
 *
 * Verifies the deterministic 12-state machine: legal transitions, invalid
 * transition rejection, terminal states, and transition telemetry.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AgentStateMachine,
  InvalidStateTransitionError,
  VALID_AGENT_TRANSITIONS,
} from "./state-machine.js";
import { AGENT_STATES, TERMINAL_AGENT_STATES } from "./types.js";

test("state machine exposes all 12 directive states", () => {
  const required = [
    "IDLE",
    "UNDERSTANDING",
    "CONTEXT_BUILDING",
    "PLANNING",
    "EXECUTING",
    "OBSERVING",
    "VERIFYING",
    "RECOVERING",
    "AWAITING_APPROVAL",
    "COMPLETED",
    "FAILED",
    "CANCELLED",
  ];
  for (const s of required) {
    assert.ok(AGENT_STATES.includes(s as (typeof AGENT_STATES)[number]), `missing state ${s}`);
  }
});

test("state machine starts IDLE and is not active", () => {
  const sm = new AgentStateMachine();
  assert.equal(sm.currentState, "IDLE");
  assert.equal(sm.isActive(), false);
  assert.equal(sm.isTerminal(), false);
});

test("valid happy-path transition UNDERSTANDING -> ... -> COMPLETED", () => {
  const sm = new AgentStateMachine("IDLE");
  sm.transition("UNDERSTANDING", "start");
  sm.transition("CONTEXT_BUILDING", "context");
  sm.transition("PLANNING", "plan");
  sm.transition("EXECUTING", "execute");
  sm.transition("OBSERVING", "observe");
  sm.transition("VERIFYING", "verify");
  sm.transition("COMPLETED", "done");
  assert.equal(sm.currentState, "COMPLETED");
  assert.equal(sm.isTerminal(), true);
  assert.equal(sm.history.length, 7);
});

test("invalid transition is rejected with InvalidStateTransitionError", () => {
  const sm = new AgentStateMachine("IDLE");
  // IDLE -> COMPLETED is not legal
  assert.throws(() => sm.transition("COMPLETED"), InvalidStateTransitionError);
  assert.equal(sm.currentState, "IDLE");
});

test("terminal states have no legal outgoing transitions", () => {
  for (const terminal of TERMINAL_AGENT_STATES) {
    const sm = new AgentStateMachine(terminal);
    for (const target of AGENT_STATES) {
      assert.equal(
        sm.canTransitionTo(target),
        false,
        `${terminal} should not transition to ${target}`
      );
    }
  }
});

test("transition emits history with from/to and reason", () => {
  const sm = new AgentStateMachine();
  const ev = sm.transition("UNDERSTANDING", "analyze");
  assert.equal(ev.fromState, "IDLE");
  assert.equal(ev.toState, "UNDERSTANDING");
  assert.equal(ev.reason, "analyze");
  assert.ok(ev.timestamp);
});

test("every transition table entry points to valid states", () => {
  for (const from of AGENT_STATES) {
    const targets = VALID_AGENT_TRANSITIONS[from];
    assert.ok(Array.isArray(targets), `${from} must have a targets array`);
    for (const t of targets) {
      assert.ok(AGENT_STATES.includes(t), `${from} -> ${t} must be a real state`);
    }
  }
});

test("onTransition listener fires on transitions", () => {
  const sm = new AgentStateMachine();
  const seen: string[] = [];
  sm.onTransition((ev) => {
    seen.push(`${ev.fromState}->${ev.toState}`);
  });
  sm.transition("UNDERSTANDING");
  sm.transition("CONTEXT_BUILDING");
  assert.deepEqual(seen, ["IDLE->UNDERSTANDING", "UNDERSTANDING->CONTEXT_BUILDING"]);
});
