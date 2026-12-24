// The CLI loads this at every `rig context` and `rig scope`. Keep the project compiler out: it brings in the workflow
// engine, and with it the queue, session and launch code.
export {
  validateMissionComposition,
  LifecycleManifestValidationError,
  type LifecycleMissionMember,
} from "./domain/lifecycle-manifest.js";
