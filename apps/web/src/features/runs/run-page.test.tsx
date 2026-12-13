import { gapText } from "@/contracts/v1/runs";
import { render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import RunPage from "@/app/(product)/app/[workspace]/[environment]/activity/runs/[run]/page";
import type { RunDetailDto } from "@/contracts/v1/runs";
import type { RunOverviewDto } from "@/contracts/v1/dashboard";

const read = vi.hoisted(() => ({ page: vi.fn() }));
vi.mock("@/features/shell/load-view", () => ({ readForPage: read.page }));
vi.mock("@/server/modules/runs", () => ({ getRun: vi.fn() }));
vi.mock("@/server/modules/dashboard", () => ({ runOverviewOf: vi.fn() }));
// Client parts with their own tests, which need a router and a session.
vi.mock("@/features/guidance/components/page-tour", () => ({
  PageTour: () => null,
}));
vi.mock("@/features/stops/components/run-stop-control", () => ({
  RunStopControl: () => null,
}));

const at = "2026-12-12T10:00:00.000Z";
const run: RunDetailDto & RunOverviewDto = {
  id: "6a1f9c1e-62d4-4d8e-9f0f-1b2c3d4e5f60",
  key: "acme/app/feat-page",
  keys: {},
  installationName: "bot-dev",
  agentKey: "bot",
  createdAt: at,
  lastActivityAt: at,
  steps: 0,
  actions: 0,
  held: 0,
  agents: [],
  holding: null,
  status: "running",
  job: null,
  usage: null,
  stop: null,
  active: null,
  outcome: null,
  budgets: [],
  guards: [],
  overlaps: [],
  timeline: [],
  refused: { at, code: "INVALID_INPUT" },
  unanswered: {
    total: 1,
    calls: [
      {
        tool: "outbox",
        operation: "publish",
        entries: ["two-runs"],
        at,
        receivedAt: at,
      },
    ],
  },
};

test("a run's page shows the calls that went ahead unanswered, and the report refused", async () => {
  read.page.mockResolvedValue({ run, canManage: false });
  render(
    await RunPage({
      params: Promise.resolve({
        workspace: "acme",
        environment: "dev",
        run: run.id,
      }),
      searchParams: Promise.resolve({}),
    }),
  );
  expect(
    screen.getByRole("region", { name: "Unanswered calls" }),
  ).toHaveTextContent("outbox.publish");
  expect(
    screen.getByRole("region", { name: "Refused report" }),
  ).toHaveTextContent(gapText(run.refused!));
});
