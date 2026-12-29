import test from "node:test";
import assert from "node:assert/strict";
import { STUDIO_API, studioHtml, studioScript } from "./studio.js";

test("Operational dashboard exposes Skills, Automation, Knowledge and System routes with working data hooks", () => {
  const html = studioHtml();
  const script = studioScript();
  for (const route of ["skills", "automation", "evidence", "system"]) {
    assert.match(html, new RegExp(`href="#${route}" data-route="${route}"`));
    assert.match(script, new RegExp(`${route}:\\[`));
  }
  assert.match(script, /async function renderSkills\(\)/);
  assert.match(script, /request\(api\.skills\)/);
  assert.match(script, /skillLifecycle/);
  assert.match(script, /data-skill-enable/);
  assert.match(script, /data-skill-disable/);
  assert.match(script, /data-skill-run/);
  assert.match(script, /runSkill/);
  assert.match(script, /loadSkillHistory/);
  assert.match(script, /api\.skillsHistory/);
  assert.match(script, /api\.skills \+ '\/import'/);
  assert.equal(STUDIO_API.skills, "/skills");
  assert.equal(STUDIO_API.harnesses, "/harnesses");
  assert.equal(STUDIO_API.approvalsHistory, "/approvals/history");
  assert.equal(STUDIO_API.skillsHistory, "/skills/history");
});

test("Automation workspace surfaces existing improvement + recipe capabilities without inventing triggers", () => {
  const script = studioScript();
  assert.match(script, /async function renderAutomation\(\)/);
  assert.match(script, /Continuous improvement loop/);
  assert.match(script, /Improvement proposals/);
  assert.match(script, /Workflow recipes/);
  assert.match(script, /Governed automation scheduler/);
  assert.match(script, /automation-create-form/);
  assert.match(script, /\/automation\/definitions/);
  assert.match(script, /data-auto-run/);
  assert.match(script, /data-auto-pause/);
  assert.match(script, /data-run-cancel/);
  assert.match(script, /api\.settings, \{ method: 'PATCH'/);
  assert.match(script, /data-proposal-approve/);
  assert.match(script, /data-recipe-plan/);
});

test("Overview dashboard derives health, approvals, agents, verification, execution and blockers from live APIs", () => {
  const script = studioScript();
  const start = script.indexOf("async function renderOverview()");
  const end = script.indexOf("async function renderNewMission()");
  const view = script.slice(start, end);
  assert.ok(start !== -1 && end > start);
  assert.match(view, /request\(api\.dashboardState\)/);
  assert.match(view, /request\(api\.providers\)/);
  assert.match(view, /request\(api\.systemStatus\)/);
  assert.match(view, /request\(api\.approvals\)/);
  assert.match(view, /request\(api\.harnesses\)/);
  assert.match(view, /Active \/ queued missions/);
  assert.match(view, /Pending approvals/);
  assert.match(view, /Agents assigned/);
  assert.match(view, /Verification/);
  assert.match(view, /Warnings &amp; blockers/);
  assert.match(view, /Recent execution activity/);
  assert.match(view, /Recent governance activity/);
});

test("System diagnostics and settings render real data and expose no secret values", () => {
  const script = studioScript();
  const sysStart = script.indexOf("async function renderSystem()");
  const sysEnd = script.indexOf("async function askConsoleModel()");
  const systemView = script.slice(sysStart, sysEnd);
  assert.match(systemView, /request\(api\.systemStatus\)/);
  assert.match(systemView, /request\(api\.audit/);
  assert.match(systemView, /request\(api\.providers\)/);
  assert.match(systemView, /Recent failures/);
  assert.match(systemView, /Refresh diagnostics/);
  const setStart = script.indexOf("async function renderSettings()");
  const setEnd = script.indexOf("/* ==========================================================================\n   6. REMAINING SURFACES");
  const settingsView = script.slice(setStart, setEnd);
  assert.match(settingsView, /request\(api\.settings\)/);
  assert.match(settingsView, /request\(api\.providers\)/);
  assert.match(settingsView, /request\(api\.harnesses\)/);
  assert.match(settingsView, /settings-improvement-form/);
  assert.match(settingsView, /Secrets and credentials are never returned/);
  assert.doesNotMatch(script, /sk-[A-Za-z0-9]{20,}/, "no credential-like literals in the client");
});

test("Agents and approvals surfaces show runtime harnesses, dev harness separation and decision history", () => {
  const script = studioScript();
  assert.match(script, /request\(api\.harnesses\)/);
  assert.match(script, /Runtime harnesses/);
  assert.match(script, /Development harnesses/);
  assert.match(script, /OpenCode and Pi are development-time engineering harnesses/);
  assert.match(script, /loadApprovalHistory/);
  assert.match(script, /api\.approvalsHistory/);
  assert.match(script, /Decision history/);
});

test("Mission workspace has no nonfunctional controls: read-only transcript and trace-backed modification records", () => {
  const script = studioScript();
  assert.doesNotMatch(script, /chat-reply-form/, "nonfunctional reply form is removed");
  assert.match(script, /This transcript is read-only/);
  assert.match(script, /File Modification Records/);
  assert.match(script, /trace\.toolsExecuted/);
});

test("Company Brain workspace exposes ingestion, search, citations, provenance, lifecycle and evaluation controls", () => {
  const html = studioHtml();
  const script = studioScript();
  assert.match(html, /href="#company-brain" data-route="company-brain"/);
  assert.match(script, /"company-brain":\[/);
  assert.match(script, /async function renderCompanyBrain\(\)/);
  assert.match(script, /\/company-brain\/stats/);
  assert.match(script, /\/company-brain\/documents/);
  assert.match(script, /\/company-brain\/answer/);
  assert.match(script, /\/company-brain\/evaluate/);
  assert.match(script, /cb-ingest-form/);
  assert.match(script, /cb-answer-form/);
  assert.match(script, /data-cb-inspect/);
  assert.match(script, /data-cb-reindex/);
  assert.match(script, /data-cb-delete/);
  assert.match(script, /cb-run-eval/);
  assert.match(script, /Citations/);
  assert.match(script, /Retrieval diagnostics/);
  assert.match(script, /Permission isolation/);
});

test("New mission form captures constraints and acceptance criteria", () => {
  const script = studioScript();
  assert.match(script, /id="mission-constraints"/);
  assert.match(script, /id="mission-acceptance"/);
  assert.match(script, /mission-acceptance.*split/);
  assert.match(script, /acceptanceCriteria/);
  assert.match(script, /Constraints/);
});

test("QUACK Studio script parses as valid JavaScript", () => {
  assert.doesNotThrow(() => new Function(studioScript()));
});
