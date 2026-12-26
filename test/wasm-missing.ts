// Programs of conformance/run that need what a page and a plugin do not have: files, tasks, the network, processes.
// Whatever is missing there must not get lost unseen.
export const missingRun =
  "any-format atomic atomic-assign audio-limit blocks-between-threads chan-send-recv choice-in-branches closure-again-task decimal every every-task exit-tasks fs-watch-gone generator-tasks guard-cut json-after-zip limit-cut limit-text-cut lock-only-written mutex never-in-contract select-fair sql-marker stack-deep stack-thread task-arguments task-await task-cancel-defer task-deadlock task-failed task-give task-parallel tasks-in-task temporary-task ui-covered ui-same-key ui-spec".split(" ");
