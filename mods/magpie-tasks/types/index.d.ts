// The contract magpie-tasks ships: the session values other plugins read.
declare module 'claude-code' {
  interface PluginState {
    'magpie-tasks': {
      /**
       * True while this session's role is router or architect: magpie-tasks then routes and gates
       * its subagents' tool calls by their agentId. A plugin's `$.tool.call` carries no agentId, so a
       * plugin that runs a subagent's tools itself (magpie-code-mode) stays out of such a session.
       */
      routesSubagents: boolean
    }
  }
}
