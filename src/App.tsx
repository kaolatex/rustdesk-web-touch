import React, { useState } from 'react';
import type { ConnectionParams, SavedHost } from './types/rustdesk';
import { loadSavedHosts, removeSavedHost, saveHost } from './utils/storage';
import { ConnectionHub } from './components/ConnectionHub';
import { RemoteSession } from './components/RemoteSession';

export const App: React.FC = () => {
  const [savedHosts, setSavedHosts] = useState<SavedHost[]>(() => loadSavedHosts());
  const [activeSession, setActiveSession] = useState<ConnectionParams | null>(null);

  const handleConnect = (params: ConnectionParams) => {
    if (!params.demoMode) {
      const updated = saveHost({
        remoteId: params.remoteId,
        alias: params.alias ?? '',
        password: params.password,
        rememberPassword: Boolean(params.rememberPassword),
        server: params.server,
      });
      setSavedHosts(updated);
    }
    setActiveSession(params);
  };

  const handleDeleteHost = (remoteId: string) => {
    setSavedHosts(removeSavedHost(remoteId));
  };

  const handleSwitchToDemo = () => {
    if (!activeSession) return;
    setActiveSession({
      ...activeSession,
      demoMode: true,
      alias: 'Interactive Touch Sandbox',
    });
  };

  if (activeSession) {
    return (
      <RemoteSession
        params={activeSession}
        onDisconnect={() => setActiveSession(null)}
        onSwitchToDemo={handleSwitchToDemo}
      />
    );
  }

  return (
    <ConnectionHub
      savedHosts={savedHosts}
      onConnect={handleConnect}
      onDeleteHost={handleDeleteHost}
    />
  );
};

export default App;
