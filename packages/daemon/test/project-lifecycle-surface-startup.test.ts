import { expect, it, vi } from "vitest";

// `rig context` and `rig scope` load this surface at every start, for the mission-composition check alone. The project
// compiler reaches the workflow engine, and through it the queue, session and launch code and zod: most of what
// `rig context work-install` used to load.
vi.mock("zod", () => { throw new Error("zod was loaded with the project lifecycle surface"); });
vi.mock("../src/domain/queue-repository.js", () => { throw new Error("the queue was loaded with the project lifecycle surface"); });

it("loads the mission-composition check without the workflow engine, the queue or zod", async () => {
  const surface = await import("../src/project-lifecycle-surface.js");
  expect(surface.validateMissionComposition).toBeTypeOf("function");
  expect(surface.LifecycleManifestValidationError).toBeTypeOf("function");
});
