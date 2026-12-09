import { useState, useEffect, useRef } from 'react';
import { RotateCw, Copy, Printer, X, ChevronLeft, ChevronRight } from 'lucide-react';
import { useLocation } from 'react-router-dom';
import { fetchHistory } from '../api/endpoints';
import { ApiError } from '../api/client';
import './History.css';

const ITEMS_PER_PAGE = 5;

export default function History() {
  const [history, setHistory] = useState([]);
  const [currentPage, setCurrentPage] = useState(1);
  const [openLog, setOpenLog] = useState(null);
  const [localSearchQuery, setLocalSearchQuery] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(null);
  const [totalCount, setTotalCount] = useState(0);
  const historyRequestId = useRef(0);
  const [activeTab, setActiveTab] = useState('all');
  const [timeRange, setTimeRange] = useState('all');
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd] = useState('');
  const [customRangeError, setCustomRangeError] = useState(null);

  const location = useLocation();

  useEffect(() => {
    let active = true;
    loadHistory(() => active);
    return () => { active = false; };
  }, [location.pathname, currentPage, localSearchQuery]);

  // Page-transition safety: reset the isolated History search when navigating
  // so no stale filter state carries across routes. (History never reads the
  // top global search bar state, so the two searches are fully isolated.)
  useEffect(() => {
    setLocalSearchQuery('');
    setCurrentPage(1);
  }, [location.pathname]);

  // Reset to page 1 whenever the time range or custom bounds change so the
  // filtered view always starts at the first page.
  useEffect(() => {
    setCustomRangeError(null);
    if (timeRange === 'custom' && customStart && customEnd) {
      const startMs = new Date(customStart).getTime();
      const endMs = new Date(customEnd).getTime();
      if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
        setCustomRangeError(null);
      } else if (startMs > endMs) {
        setCustomRangeError('Start date/time must be before end date/time.');
      }
    }
    setCurrentPage(1);
  }, [timeRange, customStart, customEnd]);

  const loadHistory = async (isActive = () => true) => {
    const requestId = ++historyRequestId.current;
    setIsLoading(true);
    setError(null);
    try {
      const data = await fetchHistory({
        limit: ITEMS_PER_PAGE,
        skip: (currentPage - 1) * ITEMS_PER_PAGE,
        search: localSearchQuery.trim(),
      });
      if (!isActive() || requestId !== historyRequestId.current) {return;}
      const results = Array.isArray(data && data.entries) ? data.entries : [];
      setHistory(
        results.filter(Boolean).map((r, index) => ({
          id: r._id || `${r.recordType || 'history'}-${index}`,
          scheduleName: r.name || r.url || 'Unknown schedule',
          status: r.status,
          timestamp: r.timestamp ? new Date(r.timestamp).toLocaleString() : '-',
          timestampMs: r.timestamp ? new Date(r.timestamp).getTime() : null,
          errorMessage: r.errorMessage || r.error || '',
          error: r.errorMessage || r.error || '',
          statusCode: r.statusCode ?? null,
          responseTimeMs: r.responseTimeMs,
          consecutiveFailures: r.consecutiveFailures,
          recordType: r.recordType,
          eventType: r.eventType,
          emailStatus: r.emailStatus,
          alertType: r.alertType,
          recipientCount: r.recipientCount,
        }))
      );
      setTotalCount(Number(data && data.totalCount) || 0);
    } catch (err) {
      if (!isActive() || requestId !== historyRequestId.current) {return;}
      if (err instanceof ApiError) {
        setError(err.message || 'Failed to load history.');
      } else {
        setError('An unexpected error occurred while loading history.');
      }
      setHistory([]);
      setTotalCount(0);
    } finally {
      if (isActive() && requestId === historyRequestId.current) {setIsLoading(false);}
    }
  };

  const handleRefresh = async () => {
    await loadHistory();
  };

  const handleViewLogs = (entry) => {
    setOpenLog(entry);
  };

  const handleCloseModal = () => {
    setOpenLog(null);
  };

  const handleCopy = (text) => {
    if (!navigator.clipboard?.writeText) {
      setError('Clipboard access is unavailable in this browser context.');
      return;
    }
    navigator.clipboard.writeText(text).catch((err) => {
      setError(`Could not copy log details: ${err?.message || 'Clipboard write failed.'}`);
    });
  };

  const formatLog = (log) => [
    `Record: ${log.recordType === 'email' ? 'Email event' : 'Scan result'}`,
    `Schedule: ${log.scheduleName ?? 'Unknown schedule'}`,

    `Timestamp: ${log.timestamp ?? '-'}`,
    `Status: ${log.recordType === 'email' ? `${log.eventType || ''} ${log.emailStatus || log.status || 'Unknown'}`.trim() : log.status || 'Unknown'}`,
    `HTTP status: ${log.statusCode ?? 'N/A'}`,
    `Response time: ${log.responseTimeMs == null ? 'N/A' : `${log.responseTimeMs} ms`}`,
    `Consecutive failures: ${log.consecutiveFailures ?? 'N/A'}`,
    `Alert type: ${log.alertType || 'N/A'}`,
    `Email recipient count: ${log.recipientCount ?? 'N/A'}`,
    `Error message: ${log.errorMessage ? log.errorMessage : 'None'}`,
  ].join('\n');

  const handlePrevPage = () => {
    if (currentPage > 1) {setCurrentPage((prev) => prev - 1);}
  };

  const handleNextPage = () => {
    if (currentPage < totalPages) {setCurrentPage((prev) => prev + 1);}
  };

  const totalPages = Math.ceil(totalCount / ITEMS_PER_PAGE) || 1;

  // Effective time-range bounds in epoch ms. `null` means "no bound".
  let rangeStartMs = null;
  let rangeEndMs = null;
  if (timeRange === '1h') {
    rangeStartMs = Date.now() - 60 * 60 * 1000;
    rangeEndMs = Date.now();
  } else if (timeRange === '24h') {
    rangeStartMs = Date.now() - 24 * 60 * 60 * 1000;
    rangeEndMs = Date.now();
  } else if (timeRange === '7d') {
    rangeStartMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
    rangeEndMs = Date.now();
  } else if (timeRange === 'custom') {
    rangeStartMs = customStart ? new Date(customStart).getTime() : null;
    rangeEndMs = customEnd ? new Date(customEnd).getTime() : null;
    if ((rangeStartMs != null && Number.isNaN(rangeStartMs)) ||
        (rangeEndMs != null && Number.isNaN(rangeEndMs))) {
      rangeStartMs = null;
      rangeEndMs = null;
    }
  }

  const searchQuery = (localSearchQuery || '').toLowerCase().trim();

  const filteredHistory = history
    .filter((h) => {
      // Tab filter
      if (activeTab === 'scan') { return h.recordType === 'scan'; }
      if (activeTab === 'email') { return h.recordType === 'email'; }
      return true;
    })
    .filter((h) => {
      // Time range filter; unbounded views retain rows without timestamps.
      const ts = h.timestampMs;
      if (ts == null || Number.isNaN(ts)) {
        return rangeStartMs == null && rangeEndMs == null;
      }
      if (rangeStartMs != null && ts < rangeStartMs) { return false; }
      if (rangeEndMs != null && ts > rangeEndMs) { return false; }
      return true;
    })
    .filter((h) => {
      // Search filter across visible fields
      if (!searchQuery) { return true; }
      const fields = [
        h.scheduleName, h.timestamp, h.status,
        h.statusCode, h.responseTimeMs, h.consecutiveFailures,
        h.eventType, h.emailStatus, h.alertType, h.recipientCount,
        h.errorMessage, h.error, h.recordType
      ];
      return fields.some((val) => String(val ?? '').toLowerCase().includes(searchQuery));
    });

  return (
    <div className="history-page">
      {customRangeError && (
        <p className="error-message" style={{ marginBottom: '10px', color: '#B91C1C', fontSize: '12px', padding: '0 12px' }}>
          {customRangeError}
        </p>
      )}
      <div className="history-toolbar">
        <div className="history-search-wrapper">
          <input
            type="text"
            placeholder="Search history..."
            className="history-search-input"
            value={localSearchQuery}
            onChange={(e) => {
              setLocalSearchQuery(e.target.value);
              setCurrentPage(1);
            }}
          />
        </div>
        <div className="history-range-wrapper">
          <select
            className="history-range-select"
            value={timeRange}
            onChange={(e) => { setTimeRange(e.target.value); setCurrentPage(1); }}
          >
            <option value="all">All time</option>
            <option value="24h">Last 24h</option>
            <option value="7d">Last 7d</option>
            <option value="1h">Last 1h</option>
            <option value="custom">Custom</option>
          </select>
          {timeRange === 'custom' && (
            <>
              <label className="history-range-label">From</label>
              <input
                type="datetime-local"
                className="history-range-input"
                value={customStart}
                onChange={(e) => { setCustomStart(e.target.value); setCurrentPage(1); }}
              />
              <label className="history-range-label">To</label>
              <input
                type="datetime-local"
                className="history-range-input"
                value={customEnd}
                onChange={(e) => { setCustomEnd(e.target.value); setCurrentPage(1); }}
              />
            </>
          )}
        </div>
        <button
          type="button"
          className="history-btn-refresh"
          onClick={handleRefresh}
          disabled={isLoading}
        >
          {isLoading ? (
            <span>Loading...</span>
          ) : (
            <>
              <RotateCw size={16} strokeWidth={2} /> Refresh
            </>
          )}
        </button>
      </div>

      {error && (
        <p className="error-message" style={{ marginBottom: '12px', color: '#DC2626', fontSize: '12px', padding: '0 12px' }}>
          {error}
        </p>
      )}

      {isLoading ? (
        <p style={{ textAlign: 'center', padding: '24px', color: '#6B7280', fontSize: '14px' }}>Loading history...</p>
      ) : (
          <>
            <div className="history-tabs">
              <button type="button" className={`history-tab ${activeTab === 'all' ? 'history-tab-active' : ''}`} onClick={() => {setActiveTab('all'); setCurrentPage(1);}}>All</button>
              <button type="button" className={`history-tab ${activeTab === 'scan' ? 'history-tab-active' : ''}`} onClick={() => {setActiveTab('scan'); setCurrentPage(1);}}>Scan Logs</button>
              <button type="button" className={`history-tab ${activeTab === 'email' ? 'history-tab-active' : ''}`} onClick={() => {setActiveTab('email'); setCurrentPage(1);}}>Email Logs</button>
            </div>
            <div className="history-table-wrap">
              {filteredHistory.length === 0 ? (
                <div className="history-empty-state">
                  <RotateCw size={30} strokeWidth={2} className="history-empty-icon" />
                  <p className="history-empty-text">
                    {filteredHistory.length === 0 && (searchQuery || timeRange !== 'all' || customStart || customEnd)
                      ? 'No matching history logs found.'
                      : activeTab === 'all'
                      ? 'No history entries found. Run scheduled checks to begin logging history.'
                      : activeTab === 'scan'
                      ? 'No scan logs found.'
                      : 'No email logs found.'}
                  </p>
                </div>
              ) : (
                <>
                  <table className="history-table">
                    <thead>
                      <tr>
                        <th>Schedule Name</th><th>Timestamp</th>{activeTab === 'all' && <th>Event Type</th>}{activeTab === 'scan' && (<><th>HTTP Code</th><th>Response Time</th></>)} {activeTab === 'email' && (<><th>Alert Type</th><th>Email Recipient Count</th></>)} <th>Status</th>{activeTab === 'scan' && <th className="history-th-actions">Actions</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {filteredHistory.map((h) => {
                        const isScan = h.recordType === 'scan';
                        const isEmail = h.recordType === 'email';
                        const statusText = isEmail ? `${h.eventType || ''} ${h.emailStatus || h.status || 'Unknown'}`.trim() || 'Unknown' : h.status || 'Unknown';
                        const statusKey = isEmail ? (h.emailStatus || h.status || 'unknown').toLowerCase() : (h.status || 'unknown').toLowerCase();
                        return (
                          <tr key={h.id}>
                            <td><div className="history-schedule-name">{h.scheduleName ?? 'Unknown schedule'}</div></td>
                            <td className="history-time">{h.timestamp ?? '-'}</td>
                            {activeTab === 'all' && (<td><span className="history-event-type">{isScan ? 'Scan' : 'Email'}</span></td>)}
                            {activeTab === 'scan' && (<><td>{h.statusCode ?? 'N/A'}</td><td>{h.responseTimeMs == null ? 'N/A' : `${h.responseTimeMs} ms`}</td></>)}
                            {activeTab === 'email' && (<><td>{h.alertType ?? 'N/A'}</td><td>{h.recipientCount ?? 'N/A'}</td></>)}
                            <td><span className={`history-status history-status-${statusKey}`}>{statusText}</span></td>
                            {activeTab === 'scan' && (<td className="history-td-actions"><button type="button" className="history-btn-view" title="View Log" aria-label="View Log" onClick={() => handleViewLogs(h)}>View Log</button></td>)}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  <div className="history-pagination">
                    <span className="history-pagination-info">Showing {totalCount ? ((currentPage - 1) * ITEMS_PER_PAGE) + 1 : 0} to {Math.min(currentPage * ITEMS_PER_PAGE, totalCount)} of {totalCount} entries</span>
                    <div className="history-pagination-nav">
                      <button type="button" className="history-pagination-btn" onClick={handlePrevPage} disabled={currentPage === 1} aria-label="Previous page"><ChevronLeft size={14} strokeWidth={2} /></button>
                      <button type="button" className="history-pagination-btn" onClick={handleNextPage} disabled={currentPage === totalPages} aria-label="Next page"><ChevronRight size={14} strokeWidth={2} /></button>
                    </div>
                  </div>
                </>
              )}
            </div>
          </>
      )}

      {openLog && (
        <div className="history-modal-overlay" onClick={handleCloseModal}>
          <div className="history-modal" onClick={(e) => e.stopPropagation()}>
            <div className="history-modal-header">
              <h2 className="history-modal-title">Log Details</h2>
              <button
                type="button"
                className="history-modal-close"
                onClick={handleCloseModal}
                aria-label="Close"
              >
                <X size={20} strokeWidth={2} />
              </button>
            </div>
            <div className="history-modal-body">
              <div className="history-modal-field">
                <span className="history-modal-field-label">Schedule Name</span>
                <span className="history-modal-field-value">{openLog.scheduleName ?? 'Unknown schedule'}</span>
              </div>
              <div className="history-modal-field">
                <span className="history-modal-field-label">Timestamp</span>
                <span className="history-modal-field-value">{openLog.timestamp ?? '-'}</span>
              </div>
              <div className="history-modal-field">
                <span className="history-modal-field-label">Status</span>
                <span className="history-modal-field-value">{openLog.status ?? 'Unknown'}</span>
              </div>
              <div className="history-modal-field">
                <span className="history-modal-field-label">HTTP Code</span>
                <span className="history-modal-field-value">{openLog.statusCode ?? 'N/A'}</span>
              </div>
              <div className="history-modal-field">
                <span className="history-modal-field-label">Response Time</span>
                <span className="history-modal-field-value">{openLog.responseTimeMs == null ? 'N/A' : `${openLog.responseTimeMs} ms`}</span>
              </div>
              <div className="history-modal-field">
                <span className="history-modal-field-label">Consecutive Failures</span>
                <span className="history-modal-field-value">{openLog.consecutiveFailures ?? 'N/A'}</span>
              </div>
              <div className="history-modal-field">
                <span className="history-modal-field-label">Error Message</span>
                <div className={`history-modal-error-message ${openLog.errorMessage ? 'history-modal-error-has' : 'history-modal-error-none'}`}>
                  {openLog.errorMessage ? openLog.errorMessage : 'None'}
                </div>
              </div>
            </div>
            <div className="history-modal-actions">
              <button
                type="button"
                className="history-btn-copy"
                onClick={() => handleCopy(formatLog(openLog))}
              >
                <Copy size={16} strokeWidth={2} /> Copy
              </button>
              <button type="button" className="history-btn-copy history-btn-print" onClick={() => window.print()}>
                <Printer size={16} strokeWidth={2} /> Print
              </button>
              <button
                type="button"
                className="history-btn-close"
                onClick={handleCloseModal}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

