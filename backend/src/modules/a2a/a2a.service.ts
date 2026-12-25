// Stable public API of the a2a module: Mike's A2A endpoint, the tokens other
// agents use to reach it, and the remote agents the assistant may delegate to.
export {
    authenticateA2aClient,
    createA2aClient,
    deleteA2aClient,
    listA2aClients,
    type A2aClientRow,
} from "./a2a.clients";
export {
    completeA2aAgentSignIn,
    createA2aAgent,
    deleteA2aAgent,
    listA2aAgents,
    refreshA2aAgent,
    signOutOfA2aAgentFor,
    startA2aAgentSignIn,
    updateA2aAgent,
    type A2aAgentView,
} from "./a2a.agents";
export { A2aRpcError, handleA2aRpc, mikeAgentCard } from "./a2a.server";
export { startRemoteTaskWatcher, type RemoteTaskWatcher } from "./a2a.watcher";
