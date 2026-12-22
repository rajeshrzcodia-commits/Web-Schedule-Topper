import { useState, useEffect, useRef, useCallback } from 'react';
import { RotateCw, Copy, Printer, X, ChevronLeft, ChevronRight } from 'lucide-react';
import { useLocation } from 'react-router-dom';
import { fetchHistory } from '../api/endpoints';
import { ApiError } from '../api/client';
import './History.css';

const ITEMS_PER_PAGE = 10;
const EMAIL_DELIVERY_STATUSES = ['sent', 'failed', 'skipped'];

const normalizeEmailStatus = (entry) => {
  const status = [entry.emailStatus, entry.status]
    .map((value) => String(value ?? '').trim().toLowerCase())
    .find((value) => EMAIL_DELIVERY_STATUSES.includes(value));
  return status || 'recorded';
};

const formatEmailStatus = (entry) => {
  const status = normalizeEmailStatus(entry);
  if (status === 'sent') {
    if (entry.eventType === 'confirmation') {return 'Confirmation Sent';}
    return String(entry.alertType || '').trim().toLowerCase() === 'test' ? 'Sent' : 'Alert Sent';
  }
  if (status === 'failed') {return 'Failed';}
  if (status === 'skipped') {return 'Skipped';}
  return 'Recorded';
};

const formatAlertType = (entry) => {
  const alertType = typeof entry.alertType === 'string' ? entry.alertType.trim() : '';
  const normalizedAlertType = alertType.toLowerCase();
  const recipientCount = normalizeRecipientCount(entry.recipientCount);
  if ((normalizeEmailStatus(entry) === 'skipped' && recipientCount === 0) || ['no email', 'no_email'].includes(normalizedAlertType)) {
    return 'No Email';
  }
  return normalizedAlertType === 'test' ? 'Test' : 'Email';
};

const normalizeRecipientCount = (value) => {
  const count = Number(value);
  return Number.isInteger(count) && count >= 0 ? count : 0;
};

const formatRecipientCount = (value) => {
  const count = normalizeRecipientCount(value);
  return `${count} ${count === 1 ? 'recipient' : 'recipients'}`;
};

export default function History() {
  const [history, setHistory] = useState([]);
  const [currentPage, setCurrentPage] = useState(1);
  const [openLog, setOpenLog] = useState(null);
  const [logHistory, setLogHistory] = useState([]);
  const [selectedLogCheckId, setSelectedLogCheckId] = useState(null);
  const [logHistoryCount, setLogHistoryCount] = useState(0);
  const [isLogHistoryLoading, setIsLogHistoryLoading] = useState(false);
  const [logHistoryError, setLogHistoryError] = useState(null);
  const [localSearchQuery, setLocalSearchQuery] = useState('');
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(null);
  const [totalCount, setTotalCount] = useState(0);
  const historyRequestId = useRef(0);
  const logHistoryRequestId = useRef(0);
  const [activeTab, setActiveTab] = useState('all');
  const [timeRange, setTimeRange] = useState('all');
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd] = useState('');
  const [customRangeError, setCustomRangeError] = useState(null);

  const location = useLocation();

  useEffect(() => {
    const requestId = ++logHistoryRequestId.current;
    setSelectedLogCheckId(null);
    if (!openLog) {
      setLogHistory([]);
      setLogHistoryCount(0);
      setLogHistoryError(null);
      setIsLogHistoryLoading(false);
      return undefined;
    }
    if (!openLog.targetUrl && !openLog.targetId) {
      setLogHistory([]);
      setLogHistoryCount(0);
      setLogHistoryError('No target URL or ID is available for this scan.');
      setIsLogHistoryLoading(false);
      return undefined;
    }

    let active = true;
    const loadLogHistory = async () => {
      setIsLogHistoryLoading(true);
      setLogHistoryError(null);
      try {
        const pageSize = 1000;
        let skip = 0;
        let count = 0;
        const records = [];
        const fetchParams = { limit: pageSize, skip, recordType: 'scan' };
        if (openLog.targetId) {
          fetchParams.targetId = openLog.targetId;
        } else {
          fetchParams.targetUrl = openLog.targetUrl;
        }
        do {
          const data = await fetchHistory(fetchParams);
          if (!active || requestId !== logHistoryRequestId.current) {return;}
          const entries = Array.isArray(data?.entries) ? data.entries : [];
          count = Number.isFinite(Number(data?.totalCount)) ? Number(data.totalCount) : records.length + entries.length;
          records.push(...entries);
          skip += entries.length;
          fetchParams.skip = skip;
          if (!entries.length) {break;}
        } while (skip < count);
        const parsedRecords = records.map((record, index) => {
          const timestampMs = record.timestamp ? new Date(record.timestamp).getTime() : NaN;
          const scheduledAtMs = record.scheduledAt ? new Date(record.scheduledAt).getTime() : NaN;
          const statusCode = record.statusCode == null || record.statusCode === '' ? null : Number(record.statusCode);
          const responseTimeMs = record.responseTimeMs == null || record.responseTimeMs === '' ? null : Number(record.responseTimeMs);
          return {
            id: record._id || `scan-${index}`,
            timestampMs: Number.isFinite(timestampMs) ? timestampMs : null,
            scheduledAtMs: Number.isFinite(scheduledAtMs) ? scheduledAtMs : null,
            triggerSource: typeof record.triggerSource === 'string' ? record.triggerSource : 'scheduled',
            targetId: typeof record.targetId === 'string' ? record.targetId : null,
            status: typeof record.status === 'string' ? record.status : 'unknown',
            statusCode: Number.isFinite(statusCode) ? statusCode : null,
            responseTimeMs: Number.isFinite(responseTimeMs) && responseTimeMs >= 0 ? responseTimeMs : null,
            errorMessage: typeof record.errorMessage === 'string'
              ? record.errorMessage.trim()
              : typeof record.error === 'string' ? record.error.trim() : '',
          };
        }).filter((record) => record.timestampMs !== null)
          .sort((a, b) => a.timestampMs - b.timestampMs);
        setLogHistory(parsedRecords);
        setLogHistoryCount(count);
        setSelectedLogCheckId(parsedRecords.length ? parsedRecords[parsedRecords.length - 1].id : null);
      } catch (err) {
        if (!active || requestId !== logHistoryRequestId.current) {return;}
        setLogHistoryError(err instanceof ApiError ? err.message : 'Could not load check history.');
      } finally {
        if (active && requestId === logHistoryRequestId.current) {setIsLogHistoryLoading(false);}
      }
    };
    loadLogHistory();
    return () => { active = false; };
  }, [openLog]);

  useEffect(() => {
    const timeout = setTimeout(() => setDebouncedSearchQuery(localSearchQuery.trim()), 300);
    return () => clearTimeout(timeout);
  }, [localSearchQuery]);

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
    if (timeRange === 'custom') {
      if (!customStart || !customEnd) {
        setCustomRangeError('Enter both a start and end date/time.');
      } else if (!Number.isFinite(new Date(customStart).getTime()) || !Number.isFinite(new Date(customEnd).getTime())) {
        setCustomRangeError('Enter valid start and end date/time values.');
      } else if (new Date(customStart).getTime() > new Date(customEnd).getTime()) {
        setCustomRangeError('Start date/time must be before end date/time.');
      }
    }
    setCurrentPage(1);
  }, [timeRange, customStart, customEnd]);

  const loadHistory = useCallback(async (isActive = () => true) => {
    const requestId = ++historyRequestId.current;
    if (timeRange === 'custom' && (!customStart || !customEnd || !Number.isFinite(new Date(customStart).getTime()) || !Number.isFinite(new Date(customEnd).getTime()) || new Date(customStart) > new Date(customEnd))) {
      setHistory([]);
      setTotalCount(0);
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    setError(null);
    try {
      const now = Date.now();
      const rangeDuration = { '1h': 60 * 60 * 1000, '24h': 24 * 60 * 60 * 1000, '7d': 7 * 24 * 60 * 60 * 1000 }[timeRange];
      const data = await fetchHistory({
        limit: ITEMS_PER_PAGE,
        skip: (currentPage - 1) * ITEMS_PER_PAGE,
        search: debouncedSearchQuery,
        recordType: activeTab === 'all' ? undefined : activeTab,
        start: timeRange === 'custom' ? (customStart ? new Date(customStart).toISOString() : undefined) : (rangeDuration ? new Date(now - rangeDuration).toISOString() : undefined),
        end: timeRange === 'custom' ? (customEnd ? new Date(customEnd).toISOString() : undefined) : (rangeDuration ? new Date(now).toISOString() : undefined),
      });
      if (!isActive() || requestId !== historyRequestId.current) {return;}
      const results = Array.isArray(data && data.entries) ? data.entries : [];
      setHistory(
        results.filter(Boolean).map((r, index) => ({
          id: r._id || `${r.recordType || 'history'}-${index}`,
          scheduleName: r.name || r.url || 'Unknown schedule',
          targetUrl: typeof r.url === 'string' ? r.url : '',
          targetId: typeof r.targetId === 'string' ? r.targetId : null,
          status: r.status,
          timestamp: r.timestamp ? new Date(r.timestamp).toLocaleString() : '-',
          timestampMs: r.timestamp ? new Date(r.timestamp).getTime() : null,
          scheduledAt: r.scheduledAt ? new Date(r.scheduledAt).toLocaleString() : null,
          scheduledAtMs: r.scheduledAt ? new Date(r.scheduledAt).getTime() : null,
          triggerSource: typeof r.triggerSource === 'string' ? r.triggerSource : 'scheduled',
          errorMessage: r.errorMessage || r.error || '',
          error: r.errorMessage || r.error || '',
          statusCode: r.statusCode ?? null,
          responseTimeMs: r.responseTimeMs,
          consecutiveFailures: r.consecutiveFailures,
          recordType: r.recordType,
          eventType: r.eventType === 'confirmation' ? 'confirmation' : 'alert',
          emailStatus: r.emailStatus ?? r.status,
          alertType: typeof r.alertType === 'string' ? r.alertType.trim() : '',
          recipientCount: normalizeRecipientCount(r.recipientCount),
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
  }, [currentPage, debouncedSearchQuery, activeTab, timeRange, customStart, customEnd]);

  useEffect(() => {
    let active = true;
    loadHistory(() => active);
    return () => { active = false; };
  }, [location.pathname, loadHistory]);

  const handleRefresh = async () => {
    await loadHistory();
  };

  const handleViewLogs = (entry) => {
    setSelectedLogCheckId(null);
    setLogHistory([]);
    setLogHistoryCount(0);
    setLogHistoryError(null);
    setIsLogHistoryLoading(true);
    setOpenLog(entry);
  };

  const handleCloseModal = () => {
    setSelectedLogCheckId(null);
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
    `Schedule: ${log.scheduleName ?? 'Unknown schedule'}`,
    `Target: ${log.targetUrl || 'N/A'}`,
    `Target ID: ${log.targetId || 'N/A'}`,
    `Timestamp: ${log.timestamp ?? '-'}`,
    `Scheduled At: ${log.scheduledAt ?? 'N/A'}`,
    `Trigger: ${log.triggerSource ?? 'scheduled'}`,
    `Status: ${log.status || 'Unknown'}`,
    `HTTP status: ${log.statusCode ?? 'N/A'}`,
    `Response time: ${log.responseTimeMs == null ? 'N/A' : `${log.responseTimeMs} ms`}`,
    `Consecutive failures: ${log.consecutiveFailures ?? 'N/A'}`,
    `Alert type: ${formatAlertType(log)}`,
    `Email recipient count: ${formatRecipientCount(log.recipientCount)}`,
    `Error message: ${log.errorMessage ? log.errorMessage : 'None'}`,
  ].join('\n');

  const handlePrevPage = () => {
    if (currentPage > 1) {setCurrentPage((prev) => prev - 1);}
  };

  const handleNextPage = () => {
    if (currentPage < totalPages) {setCurrentPage((prev) => prev + 1);}
  };

  const totalPages = Math.max(1, Math.ceil(totalCount / ITEMS_PER_PAGE));

  useEffect(() => {
    if (currentPage > totalPages) {setCurrentPage(totalPages);}
  }, [currentPage, totalPages]);

  const filteredHistory = history;
  const latestLogCheck = logHistory.length ? logHistory[logHistory.length - 1] : null;
  const selectedLogCheck = logHistory.find((record) => record.id === selectedLogCheckId) || latestLogCheck;
  const selectedLogStatus = selectedLogCheck?.status.toLowerCase() === 'up'
    ? 'UP'
    : selectedLogCheck?.status.toLowerCase() === 'down' ? 'DOWN' : 'Unknown';
  const selectedLogMessage = selectedLogStatus === 'UP'
    ? 'None'
    : selectedLogStatus === 'DOWN'
      ? selectedLogCheck?.errorMessage || (selectedLogCheck?.statusCode != null ? `HTTP ${selectedLogCheck.statusCode}` : 'Failure details unavailable')
      : selectedLogCheck?.errorMessage || 'None';
  const selectedLogHasError = selectedLogStatus !== 'UP' && Boolean(selectedLogCheck?.errorMessage || selectedLogCheck?.statusCode != null);
  const upLogChecks = logHistory.filter((record) => record.status.toLowerCase() === 'up').length;
  const latestLogStatus = latestLogCheck?.status.toLowerCase() === 'up'
    ? 'UP'
    : latestLogCheck?.status.toLowerCase() === 'down' ? 'DOWN' : 'Unknown';
  const uptimePercentage = logHistory.length ? Math.round((upLogChecks / logHistory.length) * 1000) / 10 : null;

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
                    {filteredHistory.length === 0 && (debouncedSearchQuery || timeRange !== 'all')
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
                      <tr>{[
                        <th key="schedule-name">Schedule Name</th>,
                        <th key="timestamp">Timestamp</th>,
                        ...(activeTab === 'all' ? [<th key="event-type">Event Type</th>] : []),
                        ...(activeTab === 'scan' ? [
                          <th key="http-code">HTTP Code</th>,
                          <th key="response-time">Response Time</th>,
                        ] : []),
                        ...(activeTab === 'email' ? [
                          <th key="alert-type">Alert Type</th>,
                          <th key="recipient-count">Email Recipient Count</th>,
                        ] : []),
                        <th key="status">Status</th>,
                        ...(activeTab === 'scan' ? [<th className="history-th-actions" key="actions">Actions</th>] : []),
                      ]}</tr>
                    </thead>
                    <tbody>
                      {filteredHistory.map((h) => {
                        const isScan = h.recordType === 'scan';
                        const isEmail = h.recordType === 'email';
                        const statusText = isEmail ? formatEmailStatus(h) : h.status || 'Unknown';
                        const statusKey = isEmail ? normalizeEmailStatus(h) : String(h.status || 'unknown').toLowerCase();
                        return (
                          <tr key={h.id}>{[
                            <td key="schedule-name"><div className="history-schedule-name">{h.scheduleName ?? 'Unknown schedule'}</div></td>,
                            <td className="history-time" key="timestamp">{h.timestamp ?? '-'}</td>,
                            ...(activeTab === 'all' ? [<td key="event-type"><span className="history-event-type">{isScan ? 'Scan' : 'Email'}</span></td>] : []),
                            ...(activeTab === 'scan' ? [
                              <td key="http-code">{h.statusCode ?? 'N/A'}</td>,
                              <td key="response-time">{h.responseTimeMs == null ? 'N/A' : `${h.responseTimeMs} ms`}</td>,
                            ] : []),
                            ...(activeTab === 'email' ? [
                              <td key="alert-type">{formatAlertType(h)}</td>,
                              <td key="recipient-count">{formatRecipientCount(h.recipientCount)}</td>,
                            ] : []),
                            <td key="status"><span className={`history-status history-status-${statusKey}`}>{statusText}</span></td>,
                            ...(activeTab === 'scan' ? [
                              <td className="history-td-actions" key="actions">
                                <button type="button" className="history-btn-view" title="View Log" aria-label="View Log" onClick={() => handleViewLogs(h)}>View Log</button>
                              </td>,
                            ] : []),
                          ]}</tr>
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
          <div className="history-modal history-log-modal" onClick={(e) => e.stopPropagation()}>
            <div className="history-modal-header">
              <div className="history-log-heading">
                <h2 className="history-modal-title">View Log — {openLog.scheduleName || 'Unknown schedule'}</h2>
                {openLog.targetUrl && <p className="history-log-target">{openLog.targetUrl}</p>}
              </div>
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
              <div className="history-log-summary">
                <div className="history-log-summary-card">
                  <span className="history-modal-field-label">Current Status</span>
                  <span className={`history-log-status history-log-status-${latestLogStatus.toLowerCase()}`}>{isLogHistoryLoading ? 'Loading' : latestLogStatus}</span>
                </div>
                <div className="history-log-summary-card">
                  <span className="history-modal-field-label">Last Checked</span>
                  <span className="history-log-summary-value">{latestLogCheck ? new Date(latestLogCheck.timestampMs).toLocaleString() : 'No check recorded'}</span>
                </div>
                <div className="history-log-summary-card">
                  <span className="history-modal-field-label">30-Day Check</span>
                  <span className="history-log-summary-value">{isLogHistoryLoading ? 'Loading' : `${logHistoryCount} runs${uptimePercentage === null ? '' : ` · ${uptimePercentage}% uptime`}`}</span>
                </div>
              </div>
              <section className="history-log-section">
                <h3 className="history-log-section-title">Check History</h3>
                {logHistoryError ? <p className="history-log-message">{logHistoryError}</p>
                  : isLogHistoryLoading ? <p className="history-log-message">Loading check history...</p>
                    : logHistory.length === 0 ? <p className="history-log-message">No check history is available for this target.</p>
                      : <ol className="history-log-list">
                          {logHistory.map((record) => {
                            const status = record.status.toLowerCase() === 'up' ? 'UP' : record.status.toLowerCase() === 'down' ? 'DOWN' : 'Unknown';
                            const reason = status === 'DOWN' ? (record.errorMessage || (record.statusCode != null ? `HTTP ${record.statusCode}` : 'Check failed')) : status === 'UP' ? 'Check passed' : 'Status unavailable';
                            const timestamp = new Date(record.timestampMs).toLocaleString();
                            const scheduledAt = record.scheduledAtMs ? new Date(record.scheduledAtMs).toLocaleString() : timestamp;
                            const triggerSource = record.triggerSource || 'scheduled';
                            const isSelected = record.id === selectedLogCheckId;
                            return <li key={record.id}>
                              <button
                                type="button"
                                className={`history-log-item ${isSelected ? 'history-log-item-selected' : ''}`}
                                aria-pressed={isSelected}
                                aria-label={`Select ${status} check from ${timestamp}`}
                                onClick={() => setSelectedLogCheckId(record.id)}
                              >
                                <div className="history-log-item-content">
                                  <div className="history-log-item-heading">
                                    <strong className={`history-log-item-status history-log-item-status-${status.toLowerCase()}`}>{status}</strong>
                                    <span>{timestamp}</span>
                                  </div>
                                  <div className="history-log-item-meta">
                                    <span>Scheduled: {scheduledAt}</span>
                                    <span>Trigger: {triggerSource}</span>
                                  </div>
                                  <p>{reason}</p>
                                </div>
                              </button>
                            </li>;
                          })}
                        </ol>}
              </section>
              {!isLogHistoryLoading && selectedLogCheck && (
                <div className="history-log-selected-details">
                  <span className="history-modal-field-label">Selected Check</span>
                  <div className="history-log-selected-content">
                    <div className="history-log-selected-summary">
                      <span className={`history-log-status history-log-status-${selectedLogStatus.toLowerCase()}`}>{selectedLogStatus}</span>
                      <span>{new Date(selectedLogCheck.timestampMs).toLocaleString()}</span>
                      {selectedLogCheck.scheduledAtMs && <span>Scheduled: {new Date(selectedLogCheck.scheduledAtMs).toLocaleString()}</span>}
                      {selectedLogCheck.triggerSource && <span>Trigger: {selectedLogCheck.triggerSource}</span>}
                      {selectedLogCheck.statusCode != null && <span>HTTP {selectedLogCheck.statusCode}</span>}
                      {selectedLogCheck.responseTimeMs != null && <span>{selectedLogCheck.responseTimeMs} ms</span>}
                    </div>
                    <div className={`history-log-selected-message ${selectedLogStatus === 'UP' ? 'history-modal-error-none' : selectedLogHasError ? 'history-modal-error-has' : 'history-log-selected-message-neutral'}`}>
                      {selectedLogMessage}
                    </div>
                  </div>
                </div>
              )}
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

