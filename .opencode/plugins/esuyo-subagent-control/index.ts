// Local development loader for this repository: OpenCode auto-loads plugins
// under .opencode/plugins/, so opening this workspace loads the plugin from
// src/ without any config entries. Installing into another project uses the
// package entry point instead (see README).
export { default } from "../../../src/index.ts"
