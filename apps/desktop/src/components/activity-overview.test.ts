import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AgentOverview } from "./agent-overview";

it("preserves the agent conversation layout, status and actions through the shared overview", () => {
  const html = renderToStaticMarkup(createElement(AgentOverview, { project: "fixture", agent: "engineer",
    jobs: { current: [{ id: "task-1", key: "task:1", title: "Fix tests", status: "in_progress",
      archived: false, updatedAt: "2026-10-21T19:20:00Z" }], history: [] },
    selected: "task-1", onSelect: () => {}, actions: "Agent actions", children: "Conversation content" }));
  expect(html).toContain('aria-label="Conversations"');
  expect(html).toContain("Search conversations");
  expect(html).toContain("New chat");
  expect(html).toContain("Fix tests");
  expect(html).toContain("In progress");
  expect(html).toContain("Agent actions");
  expect(html).toContain("Conversation content");
});
it("keeps archived conversations in a collapsed archive instead of the main list", () => {
  const html = renderToStaticMarkup(createElement(AgentOverview, { project: "fixture", agent: "engineer",
    jobs: { current: [{ id: "active", key: "task:active", title: "Current conversation", status: "in_progress",
      archived: false, updatedAt: null }], history: [{ id: "old", key: "task:old", title: "Old conversation",
      status: "completed", archived: true, updatedAt: null }] },
    selected: null, onSelect: () => {}, actions: null, children: null }));
  expect(html).toContain("Current conversation");
  expect(html).toContain("Archive");
  expect(html).toContain('aria-expanded="false"');
  expect(html).not.toContain("Old conversation");
});
it("opens the archive for a selected archived conversation and preserves its link", () => {
  const html = renderToStaticMarkup(createElement(AgentOverview, { project: "fixture", agent: "engineer",
    jobs: { current: [], history: [{ id: "old", key: "task:old", title: "Old conversation",
      status: "completed", archived: true, updatedAt: null }] },
    selected: "old", onSelect: () => {}, actions: null, children: null }));
  expect(html).toContain('aria-expanded="true"');
  expect(html).toContain('href="/fixture/agents/engineer?task=old"');
  expect(html).toContain('aria-current="page"');
  expect(html).not.toContain("No conversations yet.");
});
