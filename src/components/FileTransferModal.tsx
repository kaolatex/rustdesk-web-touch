import React, { useMemo, useRef } from 'react';
import {
  ArrowUp,
  Download,
  FileText,
  Folder,
  RefreshCw,
  Upload,
  X,
} from 'lucide-react';
import type {
  FileListResult,
  FileTransferProgress,
  RemoteFileEntry,
} from '../types/rustdesk';
import { MESSAGES } from '../i18n/messages';

interface FileTransferModalProps {
  visible: boolean;
  isDemo: boolean;
  fileList: FileListResult | null;
  loading: boolean;
  transfers: FileTransferProgress[];
  onClose: () => void;
  onNavigate: (path: string) => void;
  onRefresh: () => void;
  onUploadFiles: (files: FileList, dirPath: string) => void;
  onDownloadFile: (entry: RemoteFileEntry) => void;
  onCancelTransfer: (transferId: string) => void;
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const FileTransferModal: React.FC<FileTransferModalProps> = ({
  visible,
  isDemo,
  fileList,
  loading,
  transfers,
  onClose,
  onNavigate,
  onRefresh,
  onUploadFiles,
  onDownloadFile,
  onCancelTransfer,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const sortedEntries = useMemo(() => {
    const entries = fileList?.entries ?? [];
    return [...entries].sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });
  }, [fileList]);

  if (!visible) return null;

  const currentPath = fileList?.path ?? '';
  const canGoUp = Boolean(fileList?.parentPath && fileList.parentPath !== currentPath);

  const stopProp = (e: React.SyntheticEvent) => {
    e.stopPropagation();
  };

  const handleFilePicked = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      onUploadFiles(files, currentPath);
    }
    e.target.value = '';
  };

  return (
    <div
      className="file-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={MESSAGES.files.title}
      onTouchStart={stopProp}
      onMouseDown={stopProp}
      onPointerDown={stopProp}
      onClick={onClose}
    >
      <div className="file-modal" onClick={stopProp}>
        {/* Header */}
        <div className="file-modal-head">
          <h3>{MESSAGES.files.title}</h3>
          <button
            type="button"
            className="file-modal-close"
            onClick={onClose}
            title={MESSAGES.files.closeButton}
            aria-label={MESSAGES.files.closeButton}
          >
            <X size={16} />
          </button>
        </div>

        {isDemo ? (
          <div className="file-modal-notice">{MESSAGES.files.sandboxNotice}</div>
        ) : (
          <>
            {/* Quick Root Pills */}
            {fileList && fileList.roots.length > 0 && (
              <div className="file-roots-bar">
                {fileList.roots.map((root) => (
                  <button
                    key={root.path}
                    type="button"
                    className={`file-root-pill ${
                      root.path === currentPath ? 'active' : ''
                    }`}
                    onClick={() => onNavigate(root.path)}
                  >
                    {root.label}
                  </button>
                ))}
              </div>
            )}

            {/* Action Toolbar + Current Path */}
            <div className="file-toolbar">
              <div className="file-toolbar-left">
                <button
                  type="button"
                  className="file-tool-btn"
                  disabled={!canGoUp}
                  onClick={() => {
                    if (fileList?.parentPath) onNavigate(fileList.parentPath);
                  }}
                  title={MESSAGES.files.parentFolder}
                  aria-label={MESSAGES.files.parentFolder}
                >
                  <ArrowUp size={15} />
                </button>
                <button
                  type="button"
                  className="file-tool-btn"
                  onClick={onRefresh}
                  title={MESSAGES.files.refreshButton}
                  aria-label={MESSAGES.files.refreshButton}
                >
                  <RefreshCw size={15} />
                </button>
                <div className="file-path-display" title={currentPath}>
                  {currentPath || '/'}
                </div>
              </div>

              <button
                type="button"
                className="file-upload-btn"
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={14} />
                <span>{MESSAGES.files.uploadButton}</span>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                style={{ display: 'none' }}
                onChange={handleFilePicked}
              />
            </div>

            {/* File & Directory List */}
            <div className="file-list-scroll">
              {loading && !fileList ? (
                <div className="file-empty-state">{MESSAGES.files.loading}</div>
              ) : sortedEntries.length === 0 ? (
                <div className="file-empty-state">{MESSAGES.files.emptyFolder}</div>
              ) : (
                sortedEntries.map((entry) => (
                  <div key={entry.path} className="file-entry-row">
                    {entry.isDir ? (
                      <button
                        type="button"
                        className="file-entry-main"
                        onClick={() => onNavigate(entry.path)}
                      >
                        <Folder size={16} className="file-entry-icon dir" />
                        <span className="file-entry-name">{entry.name}</span>
                      </button>
                    ) : (
                      <>
                        <div className="file-entry-main static">
                          <FileText size={16} className="file-entry-icon" />
                          <span className="file-entry-name">{entry.name}</span>
                          <span className="file-entry-size">
                            {formatByteSize(entry.size)}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="file-download-btn"
                          onClick={() => onDownloadFile(entry)}
                          title={MESSAGES.files.downloadButton}
                          aria-label={`${MESSAGES.files.downloadButton} ${entry.name}`}
                        >
                          <Download size={14} />
                          <span>{MESSAGES.files.downloadButton}</span>
                        </button>
                      </>
                    )}
                  </div>
                ))
              )}
            </div>

            {/* Active / Recent Transfers */}
            {transfers.length > 0 && (
              <div className="file-transfers-list">
                {transfers.map((tr) => {
                  const pct =
                    tr.size > 0
                      ? Math.min(100, Math.round((tr.transferred / tr.size) * 100))
                      : tr.status === 'done'
                      ? 100
                      : 0;
                  const dirLabel =
                    tr.direction === 'upload'
                      ? MESSAGES.files.uploading
                      : MESSAGES.files.downloading;
                  return (
                    <div key={tr.transferId} className="file-transfer-item">
                      <div className="file-transfer-meta">
                        <span className="file-transfer-name">
                          {dirLabel}: {tr.name}
                        </span>
                        <span className="file-transfer-pct">{pct}%</span>
                        {tr.status === 'active' && (
                          <button
                            type="button"
                            className="file-cancel-btn"
                            onClick={() => onCancelTransfer(tr.transferId)}
                          >
                            {MESSAGES.files.cancelTransfer}
                          </button>
                        )}
                      </div>
                      <div className="file-progress-track">
                        <div
                          className={`file-progress-fill ${tr.status}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
