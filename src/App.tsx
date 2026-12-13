import React, { useEffect, useState } from 'react';
import type { ConnectionParams, SavedHost } from './types/rustdesk';
import {
  DEFAULT_SERVER_CONFIG,
  clearActiveSession,
  loadActiveSession,
  loadSavedHosts,
  removeSavedHost,
  saveActiveSession,
  saveHost,
} from './utils/storage';
import {
  MESSAGES,
  SANDBOX_PATH,
  isSandboxLocation,
} from './i18n/messages';
import { ConnectionHub } from './components/ConnectionHub';
import { RemoteSession } from './components/RemoteSession';

function createSandboxParams(): ConnectionParams {
  return {
    remoteId: 'SANDBOX-LOCAL',
    password: '',
    alias: MESSAGES.sandbox.alias,
    rememberPassword: false,
    server: { ...DEFAULT_SERVER_CONFIG },
    demoMode: true,
  };
}

export const App: React.FC = () => {
  const [savedHosts, setSavedHosts] = useState<SavedHost[]>(() => loadSavedHosts());
  const [activeSession, setActiveSession] = useState<ConnectionParams | null>(() => {
    if (isSandboxLocation(window.location)) {
      return createSandboxParams();
    }
    return loadActiveSession();
  });

  useEffect(() => {
    const handlePopState = () => {
      if (isSandboxLocation(window.location)) {
        setActiveSession(createSandboxParams());
      } else {
        setActiveSession(loadActiveSession());
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const handleConnect = (params: ConnectionParams) => {
    setActiveSession(params);
  };

  const handleSessionAuthenticated = (params: ConnectionParams) => {
    if (params.demoMode) return;
    const updated = saveHost({
      remoteId: params.remoteId,
      alias: params.alias ?? '',
      password: params.password,
      rememberPassword: Boolean(params.rememberPassword),
      server: params.server,
    });
    setSavedHosts(updated);
    saveActiveSession(params);
  };

  const handleOpenSandbox = () => {
    if (!isSandboxLocation(window.location)) {
      window.history.pushState({}, '', SANDBOX_PATH);
    }
    setActiveSession(createSandboxParams());
  };

  const handleDeleteHost = (remoteId: string) => {
    setSavedHosts(removeSavedHost(remoteId));
  };

  const handleDisconnect = () => {
    clearActiveSession();
    setActiveSession(null);
    if (isSandboxLocation(window.location)) {
      window.history.replaceState({}, '', '/');
    }
  };

  if (activeSession) {
    return (
      <RemoteSession
        params={activeSession}
        onAuthenticated={() => handleSessionAuthenticated(activeSession)}
        onDisconnect={handleDisconnect}
      />
    );
  }

  return (
    <ConnectionHub
      savedHosts={savedHosts}
      onConnect={handleConnect}
      onDeleteHost={handleDeleteHost}
      onOpenSandbox={handleOpenSandbox}
    />
  );
};

export default App;
