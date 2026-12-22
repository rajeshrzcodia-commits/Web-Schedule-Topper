import { useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate, useOutletContext, useLocation } from 'react-router-dom';
import { Clock, ChevronDown, Trash2 } from 'lucide-react';
import { fetchTargets, fetchLatestResults, deleteTarget } from '../api/endpoints';
import { ApiError } from '../api/client';
import './LiveMonitor.css';

// Polling while any monitor is "checking": every 4 s, giving up after this many attempts.
const CHECKING_POLL_MS = 4000;
const MAX_CHECKING_POLLS = 12;


export default function LiveMonitor() {
  const navigate = useNavigate();
  const location = useLocation();
  const [monitors, setMonitors] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(null);
  const [deleteConfirmation, setDeleteConfirmation] = useState(null);
  const [undoItems, setUndoItems] = useState([]);
  const pendingDeletes = useRef(new Map());
  const deletedIds = useRef(new Set());
  // IDs whose DELETE request is currently in flight, so the unmount flush never repeats it.
  const inFlightDeletes = useRef(new Set());
  const mounted = useRef(true);

  const {
    globalSearchQuery = '',
    selectedFilter = null,
    setAvailableSchedules,
  } = useOutletContext() || {};

  useEffect(() => {
    mounted.current = true;
    const pendingMap = pendingDeletes.current;
    const deletedSet = deletedIds.current;
    const inFlightSet = inFlightDeletes.current;
    return () => {
      mounted.current = false;
      // Leaving the page commits any delete still in its undo window instead of dropping it.
      // Timers are cleared first so nothing fires twice; errors are swallowed (no setState after unmount).
      pendingMap.forEach((pending, id) => {
        clearTimeout(pending.timer);
        // Already being deleted by its own timer: let that request finish instead of sending a duplicate.
        if (inFlightSet.has(id)) {return;}
        deleteTarget(id)
          .then(() => { deletedSet.add(id); })
          .catch(() => {});
      });
      pendingMap.clear();
    };
  }, []);

  const hasCheckingMonitors = monitors.some((monitor) => monitor.status === 'checking');

  useEffect(() => {
    if (isLoading) {
      return undefined;
    }

    let cancelled = false;
    let checkingPolls = 0;
    let timer;

    const refreshPendingStatuses = async () => {
      // New sites get their own initial scan on creation (POST /api/scan is scheduler-only),
      // so this loop only reads results; it never triggers a scan.
      if (hasCheckingMonitors) {
        checkingPolls += 1;
      }
      const pollLimitReached = hasCheckingMonitors && checkingPolls >= MAX_CHECKING_POLLS;
      try {
        const resultsData = await fetchLatestResults();
        const latestByUrl = new Map(
          (resultsData.results || []).filter((result) => result.url)
            .map((result) => [result.url, result])
        );

        if (cancelled) {
          return;
        }
        const blockedIds = new Set([...pendingDeletes.current.keys(), ...deletedIds.current]);
        setMonitors((current) => current.filter((monitor) => !blockedIds.has(String(monitor.id))).map((monitor) => {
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
          // Out of attempts with no result yet: stop fast polling and show "Pending".
          // The slower background refresh below still resolves it once a result lands.
          if (pollLimitReached && monitor.status === 'checking') {
            return { ...monitor, status: 'pending' };
          }
          return monitor;
        }));
      } catch {
        // Keep showing the last confirmed result if a background refresh fails.
        if (pollLimitReached && !cancelled) {
          setMonitors((current) => current.map((monitor) => (
            monitor.status === 'checking' ? { ...monitor, status: 'pending' } : monitor
          )));
        }
      }

      // Once the limit flips monitors to "pending", hasCheckingMonitors changes and this
      // effect restarts on the idle interval, so no further fast poll is scheduled here.
      if (!cancelled && !pollLimitReached) {
        timer = setTimeout(refreshPendingStatuses, hasCheckingMonitors ? CHECKING_POLL_MS : 3000);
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

  const loadLatest = useCallback(async (isActive = () => true) => {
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

      const loadedMonitors = orderedTargets.map((t) => {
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
        });
      const blockedIds = new Set([...pendingDeletes.current.keys(), ...deletedIds.current]);
      setMonitors((current) => {
        const currentById = new Map(current.map((monitor) => [String(monitor.id), monitor]));
        const merged = loadedMonitors.filter((monitor) => !blockedIds.has(String(monitor.id)))
          .map((monitor) => currentById.get(String(monitor.id)) || monitor);
        return merged.filter((monitor, index) => merged.findIndex((item) => String(item.id) === String(monitor.id)) === index);
      });

      // Populate availableSchedules for the global search dropdown so monitor
      // names/URLs can be searched from the top bar on any page.
      setAvailableSchedules?.(
        orderedTargets.filter((t) => !blockedIds.has(String(t._id || t.url))).map((t) => ({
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
  }, [setAvailableSchedules]);

  useEffect(() => {
    mounted.current = true;
    let active = true;
    loadLatest(() => active);
    return () => { active = false; };
  }, [location.pathname, loadLatest]);

  const handleDelete = (monitor) => setDeleteConfirmation(monitor);

  const confirmDelete = () => {
    const monitor = deleteConfirmation;
    if (!monitor || monitor.id == null) {return;}
    const id = String(monitor.id);
    if (pendingDeletes.current.has(id)) {return;}
    setDeleteConfirmation(null);
    setError(null);
    setMonitors((current) => current.filter((item) => String(item.id) !== id));
    setAvailableSchedules?.((current) => (current || []).filter((item) => String(item.id) !== id));
    const pending = { monitor, timer: null };
    pending.timer = setTimeout(async () => {
      if (!pendingDeletes.current.has(id)) {return;}
      inFlightDeletes.current.add(id);
      try {
        await deleteTarget(id);
        inFlightDeletes.current.delete(id);
        deletedIds.current.add(id);
        pendingDeletes.current.delete(id);
        if (mounted.current) {
          setUndoItems((current) => current.filter((item) => item.id !== id));
        }
      } catch (deleteError) {
        inFlightDeletes.current.delete(id);
        pendingDeletes.current.delete(id);
        if (mounted.current) {
          setMonitors((current) => current.some((item) => String(item.id) === id) ? current : [...current, monitor].sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)));
          setAvailableSchedules?.((current) => [...(current || []).filter((item) => String(item.id) !== id), { id: monitor.id, name: monitor.name, url: monitor.url }]);
          setUndoItems((current) => current.filter((item) => item.id !== id));
          setError(deleteError instanceof ApiError ? deleteError.message || 'Failed to delete schedule.' : 'Failed to delete schedule.');
        }
      }
    }, 5000);
    pendingDeletes.current.set(id, pending);
    setUndoItems((current) => [...current.filter((item) => item.id !== id), { id, name: monitor.name || 'Unknown Monitor' }]);
  };

  const undoDelete = (id) => {
    const pending = pendingDeletes.current.get(String(id));
    if (!pending) {return;}
    clearTimeout(pending.timer);
    pendingDeletes.current.delete(String(id));
    const monitor = pending.monitor;
    deletedIds.current.delete(String(id));
    setMonitors((current) => current.some((item) => String(item.id) === String(id)) ? current : [...current, monitor].sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)));
    setAvailableSchedules?.((current) => [...(current || []).filter((item) => String(item.id) !== String(id)), { id: monitor.id, name: monitor.name, url: monitor.url }]);
    setUndoItems((current) => current.filter((item) => item.id !== String(id)));
  };

  const statusLabel = (status) => {
    if (status === 'up') {
      return 'UP';
    }
    if (status === 'down') {
      return 'DOWN';
    }
    if (status === 'pending') {
      return 'Pending';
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
                      <span className={`live-monitor-badge live-monitor-badge-${m.status === 'pending' ? 'checking' : m.status}`}>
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
      {deleteConfirmation && (
        <div className="live-monitor-delete-confirmation" role="dialog" aria-modal="true" aria-labelledby="live-monitor-delete-title">
          <div className="live-monitor-delete-confirmation-content">
            <h2 id="live-monitor-delete-title">Delete schedule?</h2>
            <p><strong>{deleteConfirmation.name || 'Unknown Monitor'}</strong></p>
            <p>{deleteConfirmation.url}</p>
            <button type="button" onClick={() => setDeleteConfirmation(null)}>Cancel</button>
            <button type="button" onClick={confirmDelete}>Confirm Delete</button>
          </div>
        </div>
      )}
      {undoItems.map((item) => (
        <div className="live-monitor-undo-toast" role="status" key={item.id}>
          <span>{item.name} will be deleted — </span>
          <button type="button" onClick={() => undoDelete(item.id)}>Undo</button>
        </div>
      ))}
    </div>
  );

}
