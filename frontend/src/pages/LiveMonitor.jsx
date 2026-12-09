import { useState, useEffect } from 'react';
import { useNavigate, useOutletContext, useLocation } from 'react-router-dom';
import { Clock, ChevronDown, Trash2 } from 'lucide-react';
import { fetchTargets, fetchLatestResults, triggerScan, getScanStatus, deleteTarget } from '../api/endpoints';
import { ApiError } from '../api/client';
import './LiveMonitor.css';


export default function LiveMonitor() {
  const navigate = useNavigate();
  const location = useLocation();
  const [monitors, setMonitors] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(null);

  const {
    globalSearchQuery = '',
    selectedFilter = null,
    setAvailableSchedules,
  } = useOutletContext() || {};

  useEffect(() => {
    let active = true;
    loadLatest(() => active);
    return () => { active = false; };
  }, [location.pathname]);

  const hasCheckingMonitors = monitors.some((monitor) => monitor.status === 'checking');

  useEffect(() => {
    if (isLoading) {
      return undefined;
    }

    let cancelled = false;
    let scanTriggered = false;
    let timer;

    const refreshPendingStatuses = async () => {
      try {
        const resultsRequest = fetchLatestResults();
        const scanStatusRequest = hasCheckingMonitors
          ? getScanStatus()
          : Promise.resolve({ running: true });
        const [resultsData, scanStatus] = await Promise.all([resultsRequest, scanStatusRequest]);
        const latestByUrl = new Map(
          (resultsData.results || []).filter((result) => result.url)
            .map((result) => [result.url, result])
        );

        if (hasCheckingMonitors && !scanStatus.running && !scanTriggered) {
          scanTriggered = true;
          try {
            await triggerScan();
          } catch (scanError) {
            // A create-triggered scan may have started between the status read
            // and this request. The existing scan will still resolve statuses.
            if (!(scanError instanceof ApiError && scanError.status === 409)) {
              setError(scanError instanceof ApiError
                ? scanError.message || 'Failed to start site check.'
                : 'Failed to start site check.');
            }
          }
        }

        if (cancelled) {
          return;
        }
        setMonitors((current) => current.map((monitor) => {
          const result = latestByUrl.get(monitor.url);
          const resultTime = result ? Date.parse(result.timestamp) || 0 : 0;
          const createdTime = Date.parse(monitor.createdAt) || 0;
          const previousResultTime = Date.parse(monitor.lastResultTimestamp) || 0;
          if (result && resultTime >= createdTime && resultTime > previousResultTime) {
            return {
              ...monitor,
              status: result.status === 'up' ? 'up' : 'down',
              lastResultTimestamp: result.timestamp,
            };
          }
          return monitor;
        }));
      } catch {
        // Keep showing the last confirmed result if a background refresh fails.
      }

      if (!cancelled) {
        timer = setTimeout(refreshPendingStatuses, hasCheckingMonitors ? 500 : 3000);
      }
    };

    timer = setTimeout(refreshPendingStatuses, hasCheckingMonitors ? 250 : 3000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [hasCheckingMonitors, isLoading]);

  // Page-transition safety: reset availableSchedules on unmount so stale
  // items never carry over to other pages.
  useEffect(() => {
    return () => {
      setAvailableSchedules?.([]);
    };
  }, [setAvailableSchedules]);

  const loadLatest = async (isActive = () => true) => {
    setIsLoading(true);
    setError(null);
    try {
      const [targetsData, resultsData] = await Promise.all([
        fetchTargets(),
        fetchLatestResults(),
      ]);
      if (!isActive()) {
        return;
      }
      const targets = Array.isArray(targetsData?.targets) ? targetsData.targets.filter(Boolean) : [];
      const results = Array.isArray(resultsData?.results) ? resultsData.results.filter(Boolean) : [];

      // Match the latest result to each target, ignoring results from before a
      // target was created so a newly added schedule shows its own scan state.
      const resultByUrl = {};
      results.forEach((r) => {
        if (r.url) {resultByUrl[r.url] = r;}
      });

      // Newest-first order with a safe createdAt fallback so sorting
      // never produces NaN and the newest-stored entry stands first.
      const orderedTargets = [...targets].sort((a, b) => {
        const at = Date.parse(a.createdAt) || 0;
        const bt = Date.parse(b.createdAt) || 0;
        return bt - at;
      });

      setMonitors(
        orderedTargets.map((t) => {
          const r = resultByUrl[t.url];
          const resultIsCurrent = r
            && (Date.parse(r.timestamp) || 0) >= (Date.parse(t.createdAt) || 0);
          return {
            id: t._id || t.url,
            name: t.name || 'Unknown Monitor',
            url: t.url,
            status: resultIsCurrent
              ? (r.status === 'up' ? 'up' : 'down')
              : 'checking',
            lastResultTimestamp: resultIsCurrent ? r.timestamp : null,
            frequency: t.frequency || '-',
            scheduleTime: t.scheduleTime || '-',
            alertEmail: t.alertEmail || '-',
            active: t.active,
            createdAt: t.createdAt,
          };
        })
      );

      // Populate availableSchedules for the global search dropdown so monitor
      // names/URLs can be searched from the top bar on any page.
      setAvailableSchedules?.(
        orderedTargets.map((t) => ({
          id: t._id || t.url,
          name: t.name || 'Unknown Monitor',
          url: t.url,
        }))
      );
    } catch (err) {
      if (!isActive()) {
        return;
      }
      if (err instanceof ApiError) {
        setError(err.message || 'Failed to load monitor status.');
      } else {
        setError('An unexpected error occurred while loading monitors.');
      }
    } finally {
      if (isActive()) {
        setIsLoading(false);
      }
    }
  };

  const handleDelete = async (monitor) => {
    setMonitors((current) => current.filter((item) => item.id !== monitor.id));
    try {
      await deleteTarget(monitor.id);
      setAvailableSchedules?.((current) =>
        (current || []).filter((item) => item.id !== monitor.id)
      );
    } catch (deleteError) {
      setMonitors((current) => {
        if (current.some((item) => item.id === monitor.id)) {
          return current;
        }
        return [...current, monitor].sort((a, b) =>
          (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)
        );
      });
      setError(deleteError instanceof ApiError
        ? deleteError.message || 'Failed to delete schedule.'
        : 'Failed to delete schedule.');
    }
  };

  const statusLabel = (status) => {
    if (status === 'up') {
      return 'UP';
    }
    if (status === 'down') {
      return 'DOWN';
    }
    return 'Checking...';
  };

  const filteredMonitors = monitors.filter((m) => {
    if (!m) {return false;}
    if (selectedFilter) {
      return (
        String(m.name || '').toLowerCase() === String(selectedFilter.name || '').toLowerCase() ||
        String(m.url || '').toLowerCase() === String(selectedFilter.url || '').toLowerCase()
      );
    }
    const q = (globalSearchQuery || '').toLowerCase();
    if (!q) {return true;}
    return (
      String(m.name || '').toLowerCase().includes(q) ||
      String(m.url || '').toLowerCase().includes(q)
    );
  });

  return (
    <div className="live-monitor">
      <div className="live-monitor-page-header">
        <div className="live-monitor-header-left">
          {error && (
            <p className="error-message" style={{ color: '#DC2626', fontSize: '12px', margin: 0 }}>
              {error}
            </p>
          )}
        </div>
        <div className="live-monitor-header-right">
          <button type="button" className="live-monitor-btn-back" onClick={() => navigate('/dashboard')}>
            <ChevronDown size={16} strokeWidth={2} /> Back to New Check
          </button>
        </div>
      </div>

      {isLoading ? (
        <p style={{ textAlign: 'center', padding: '24px', color: '#6B7280', fontSize: '14px' }}>Loading monitors...</p>
      ) : (
        <>
          <div className="live-monitor-table-wrap">
            <table className="live-monitor-monitors-table">
              <thead>
                <tr>
                  <th>Schedule Name</th>
                  <th>Site URL</th>
                  <th>Frequency</th>
                  <th>Schedule Timing</th>
                  <th>Alert Email</th>
                  <th>Site Status</th>
                  <th className="live-monitor-th-actions">Action</th>
                </tr>
              </thead>
              <tbody>
                {filteredMonitors.map((m, i) => (
                  <tr key={m.id || i}>
                    <td>
                      <div className="live-monitor-monitor-name">
                        {m.name}
                      </div>
                    </td>
                    <td className="live-monitor-url-cell">{m.url}</td>
                    <td>{m.frequency}</td>
                    <td>{m.scheduleTime}</td>
                    <td className="live-monitor-email-cell">{m.alertEmail}</td>
                    <td>
                      <span className={`live-monitor-badge live-monitor-badge-${m.status}`}>
                        {statusLabel(m.status)}
                      </span>
                    </td>
                    <td className="live-monitor-td-actions">
                      <button
                        type="button"
                        className="live-monitor-icon-btn live-monitor-delete-btn"
                        title="Delete schedule"
                        aria-label={`Delete ${m.name || m.url}`}
                        onClick={() => handleDelete(m)}
                      >
                        <Trash2 size={16} strokeWidth={2} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {filteredMonitors.length === 0 && (
            <div className="live-monitor-empty-state">
              <Clock size={30} strokeWidth={2} className="live-monitor-empty-icon" />
              <p className="live-monitor-empty-text">No monitors match the selected status.</p>
            </div>
          )}
        </>
      )}
    </div>
  );

}
