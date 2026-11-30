// The contract tg-router ships: the session values other plugins read.
declare module 'claude-code' {
  interface PluginState {
    'tg-router': {
      /**
       * True in the Router session: tg-router refuses work in the main loop, telling a worker's calls
       * apart by agentId. A plugin that runs a subagent's tools itself with `$.tool.call`, which carries
       * no agentId (magpie-code-mode), stays out of the session's subagents.
       */
      gatesMainLoop: boolean
    }
  }
}
