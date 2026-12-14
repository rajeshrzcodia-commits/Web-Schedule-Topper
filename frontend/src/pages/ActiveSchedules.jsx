import { useState, useEffect, useRef } from 'react';
import { useOutletContext } from 'react-router-dom';
import { fetchTargets, fetchLatestResults, deleteTarget, updateTarget } from '../api/endpoints';
import { ApiError } from '../api/client';
import './ActiveSchedules.css';

export default function ActiveSchedules() {
  const {
    globalSearchQuery = '',
    selectedFilter = null,
    setAvailableSchedules,
  } = useOutletContext() || {};

  const [schedules, setSchedules] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(null);
  const [editingSchedule, setEditingSchedule] = useState(null);
  const [editValues, setEditValues] = useState(null);
  const [editError, setEditError] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  const refreshRevision = useRef(0);
  const removedIds = useRef(new Set());
  const deletingIds = useRef(new Set());
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    let refreshing = false;
    const loadTargets = async (initial = false) => {
      if (refreshing) {return;}
      refreshing = true;
      const revision = refreshRevision.current;
      try {
        const [data, latestData] = await Promise.all([
          fetchTargets(),
          fetchLatestResults(),
        ]);
        if (!active || revision !== refreshRevision.current) {
          return;
        }
        const list = Array.isArray(data?.targets) ? data.targets.filter((schedule) => schedule && schedule._id) : [];
        const uniqueList = [...new Map(list.map((schedule) => [String(schedule._id), schedule])).values()]
          .filter((schedule) => !removedIds.current.has(String(schedule._id)));
        const resultByUrl = new Map(
          (Array.isArray(latestData?.results) ? latestData.results : [])
            .filter(Boolean)
            .filter((result) => result.url)
            .map((result) => [result.url, result])
        );
        const loadedSchedules = uniqueList.map((schedule) => {
          const result = resultByUrl.get(schedule.url);
          return {
            ...schedule,
            httpCode: Number.isFinite(result?.statusCode) ? result.statusCode : null,
            lastCheckAt: result?.timestamp || null,
          };
        });
        setSchedules(loadedSchedules);
        setError(null);
        // Register schedules with the layout so the top global search bar can
        // show matching schedule names/URLs in its dropdown.
        setAvailableSchedules?.(uniqueList);
      } catch (err) {
        if (!active) {
          return;
        }
        if (err instanceof ApiError) {
          setError(err.message || 'Failed to load schedules.');
        } else {
          setError('An unexpected error occurred while loading schedules.');
        }
      } finally {
        refreshing = false;
        if (active) {
          if (initial) {setIsLoading(false);}
        }
      }
    };
    loadTargets(true);
    const interval = setInterval(() => loadTargets(false), 12000);
    return () => { active = false; clearInterval(interval); };
  }, [setAvailableSchedules]);

  useEffect(() => {
    if (!editingSchedule) {return undefined;}
    const handleKeyDown = (event) => {
      if (event.key === 'Escape' && !isSaving) {
        setEditingSchedule(null);
        setEditValues(null);
        setEditError(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [editingSchedule, isSaving]);

  const filtered = schedules.filter((s) => {
    if (!s) {return false;}
    // A click-to-filter selection takes precedence: show only that item.
    if (selectedFilter) {
      const name = String(s.name || '').toLowerCase();
      const url = String(s.url || '').toLowerCase();
      return (
        name === String(selectedFilter.name || '').toLowerCase() ||
        url === String(selectedFilter.url || '').toLowerCase()
      );
    }
    // Live query filter (clearing the input restores all items).
    const q = (globalSearchQuery || '').toLowerCase();
    if (!q) {return true;}
    return (
      String(s.name || '').toLowerCase().includes(q) ||
      String(s.url || '').toLowerCase().includes(q)
    );
  });

  const emptyText =
    selectedFilter
      ? 'No schedules match the selected filter.'
      : globalSearchQuery
      ? `No schedules match "${globalSearchQuery}".`
      : 'No schedules found. Submit a new uptime check to get started.';

  const handleDelete = async (id) => {
    if (deletingIds.current.has(String(id))) {return;}
    const schedule = schedules.find((item) => String(item._id) === String(id));
    if (!window.confirm(`Permanently delete ${schedule?.name || 'this schedule'}?`)) {return;}
    deletingIds.current.add(String(id));
    refreshRevision.current += 1;
    try {
      await deleteTarget(id);
      if (!mounted.current) {return;}
      removedIds.current.add(String(id));
      setSchedules((prev) => prev.filter((s) => String(s._id) !== String(id)));
      setAvailableSchedules?.((current) =>
        (current || []).filter((item) => String(item._id || item.id) !== String(id))
      );
      if (String(editingSchedule?._id) === String(id)) {
        setEditingSchedule(null);
        setEditValues(null);
      }
    } catch (err) {
      if (!mounted.current) {return;}
      if (err instanceof ApiError) {
        setError(err.message || 'Failed to delete schedule.');
      } else {
        setError('An unexpected error occurred while deleting.');
      }
    } finally {
      deletingIds.current.delete(String(id));
    }
  };

  const handleToggle = async (s) => {
    refreshRevision.current += 1;
    try {
      const response = await updateTarget(s._id, { active: !s.active });
      if (!mounted.current) {return;}
      refreshRevision.current += 1;
      setSchedules((prev) =>
        prev.map((t) => (String(t._id) === String(s._id) ? { ...t, ...(response?.target || {}), active: !s.active } : t))
      );
    } catch (err) {
      if (!mounted.current) {return;}
      refreshRevision.current += 1;
      if (err instanceof ApiError) {
        setError(err.message || 'Failed to update schedule.');
      } else {
        setError('An unexpected error occurred while updating.');
      }
    }
  };

  const openEdit = (schedule) => {
    setEditingSchedule(schedule);
    setEditValues({
      name: schedule.name || '',
      url: schedule.url || '',
      frequency: schedule.frequency || 'Daily',
      scheduleTime: schedule.scheduleTime || '00:00',
      alertEmail: schedule.alertEmail || '',
    });
    setEditError(null);
  };

  const closeEdit = () => {
    if (isSaving) {return;}
    setEditingSchedule(null);
    setEditValues(null);
    setEditError(null);
  };

  const handleEditSubmit = async (event) => {
    event.preventDefault();
    if (!editingSchedule || !editValues || isSaving) {return;}
    const url = editValues.url.trim();
    if (!editValues.name.trim()) {
      setEditError('Schedule Name is required.');
      return;
    }
    const email = editValues.alertEmail.trim();
    if (!/^https?:\/\//i.test(url)) {
      setEditError('Enter a valid URL beginning with http:// or https://.');
      return;
    }
    try {
      const parsedUrl = new URL(url);
      if (!['http:', 'https:'].includes(parsedUrl.protocol)) {throw new Error('invalid URL');}
    } catch {
      setEditError('Enter a valid URL beginning with http:// or https://.');
      return;
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setEditError('Enter a valid alert email address or leave it empty.');
      return;
    }
    if (!/^(?:([01]?\d|2[0-3]):[0-5]\d|(?:[1-9]|1[0-2]):[0-5]\d\s?(?:AM|PM))$/i.test(editValues.scheduleTime.trim())) {
      setEditError('Enter a valid schedule time, such as 14:30 or 2:30 PM.');
      return;
    }
    refreshRevision.current += 1;
    setIsSaving(true);
    setEditError(null);
    try {
      const payload = {
        name: editValues.name.trim(),
        url,
        frequency: editValues.frequency,
        scheduleTime: editValues.scheduleTime.trim() || '00:00',
        alertEmail: email,
      };
      const response = await updateTarget(editingSchedule._id, payload);
      if (!mounted.current) {return;}
      const updated = response?.target || { ...editingSchedule, ...payload };
      refreshRevision.current += 1;
      setSchedules((current) => current.map((item) => String(item._id) === String(updated._id || editingSchedule._id)
        ? { ...item, ...updated, httpCode: updated.url !== item.url ? null : item.httpCode, lastCheckAt: updated.url !== item.url ? null : item.lastCheckAt }
        : item));
      setAvailableSchedules?.((current) => {
        const next = [...(current || [])].filter((item) => String(item._id || item.id) !== String(editingSchedule._id));
        return [...next, { ...updated, id: updated._id || editingSchedule._id }];
      });
      setEditingSchedule(null);
      setEditValues(null);
    } catch (err) {
      if (!mounted.current) {return;}
      refreshRevision.current += 1;
      setEditError(err instanceof ApiError ? err.message || 'Failed to save schedule changes.' : 'An unexpected error occurred while saving.');
    } finally {
      if (mounted.current) {setIsSaving(false);}
    }
  };

  const statusLabel = (s) => (s.active ? 'Active' : 'Inactive');

  const formatLastCheck = (timestamp) => {
    if (!timestamp) {
      return '-';
    }
    const date = new Date(timestamp);
    if (!Number.isFinite(date.getTime())) {
      return '-';
    }
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  };

  return (
    <div className="active-schedules-page">
      {error && (
        <p className="error-message" style={{ marginBottom: '12px', color: '#DC2626', fontSize: '12px', padding: '0 12px' }}>
          {error}
        </p>
      )}
      {isLoading ? (
        <p style={{ textAlign: 'center', padding: '24px', color: '#6B7280', fontSize: '14px' }}>Loading schedules...</p>
      ) : (
        <>
          <div className="active-schedules-table-wrap">
            <table className="active-schedules-table">
              <thead>
                <tr>
                  <th className="active-schedules-th-id">ID</th>
                  <th>Schedule Name</th>
                  <th className="active-schedules-th-http-code">HTTP Code</th>
                  <th>Check Frequency</th>
                  <th>Last Check</th>
                  <th>Status</th>
                  <th className="active-schedules-th-actions">Action</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((s, index) => (
                  <tr key={s._id}>
                    <td className="active-schedules-td-id">#{index + 1}</td>
                    <td>
                      <div className="active-schedules-name">{s.name || '-'}</div>
                    </td>
                    <td className="active-schedules-http-code">{s.httpCode ?? '-'}</td>
                    <td>{s.frequency || '-'}</td>
                    <td>{formatLastCheck(s.lastCheckAt)}</td>
                    <td>
                      <span className={`active-schedules-badge active-schedules-badge-${s.active ? 'up' : 'down'}`}>
                        {statusLabel(s)}
                      </span>
                    </td>
                    <td className="active-schedules-td-actions">
                      <button
                        type="button"
                        className="active-schedules-icon-btn"
                        title="Edit"
                        aria-label="Edit"
                        onClick={() => openEdit(s)}
                      >
                        ✎
                      </button>
                      <button
                        type="button"
                        className="active-schedules-icon-btn"
                        title={s.active ? 'Deactivate' : 'Activate'}
                        aria-label={s.active ? 'Deactivate' : 'Activate'}
                        onClick={() => handleToggle(s)}
                      >
                        {s.active ? '⏸' : '▶'}
                      </button>
                      <button
                        type="button"
                        className="active-schedules-icon-btn"
                        title="Delete"
                        aria-label="Delete"
                        onClick={() => handleDelete(s._id)}
                      >
                        ✕
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {filtered.length === 0 && (
            <div className="active-schedules-empty-state">
              <p className="active-schedules-empty-text">{emptyText}</p>
            </div>
          )}
        </>
      )}
      {editingSchedule && editValues && (
        <div
          className="active-schedules-edit-overlay"
          role="presentation"
          onMouseDown={(event) => { if (event.target === event.currentTarget) {closeEdit();} }}
        >
          <form className="active-schedules-edit-modal" role="dialog" aria-modal="true" aria-labelledby="active-schedules-edit-title" onSubmit={handleEditSubmit}>
            <div className="active-schedules-edit-header">
              <h2 id="active-schedules-edit-title">{'Edit Schedule \u2014 '}{editingSchedule.name || 'Untitled Schedule'}</h2>
              <button type="button" className="active-schedules-edit-close" aria-label="Close" onClick={closeEdit} disabled={isSaving}>×</button>
            </div>
            <label>Schedule Name<input className="active-schedules-edit-input" value={editValues.name} onChange={(event) => setEditValues((current) => ({ ...current, name: event.target.value }))} /></label>
            <label>Site URL<input className="active-schedules-edit-input" value={editValues.url} onChange={(event) => setEditValues((current) => ({ ...current, url: event.target.value }))} /></label>
            <label>Check Frequency<select className="active-schedules-edit-input" value={editValues.frequency} onChange={(event) => setEditValues((current) => ({ ...current, frequency: event.target.value }))}>
              {['Every 15 Mins', 'Every 30 Mins', 'Every Hour', 'Every 6 Hours', 'Every 12 Hours', 'Daily'].map((frequency) => <option key={frequency} value={frequency}>{frequency}</option>)}
            </select></label>
            <label>Schedule Time<input className="active-schedules-edit-input" value={editValues.scheduleTime} onChange={(event) => setEditValues((current) => ({ ...current, scheduleTime: event.target.value }))} /></label>
            <label>Alert Email<input className="active-schedules-edit-input" type="email" value={editValues.alertEmail} onChange={(event) => setEditValues((current) => ({ ...current, alertEmail: event.target.value }))} /></label>
            {editError && <p className="active-schedules-edit-error" role="alert">{editError}</p>}
            <div className="active-schedules-edit-actions">
              <button type="button" className="active-schedules-edit-delete" onClick={() => handleDelete(editingSchedule._id)} disabled={isSaving || deletingIds.current.has(String(editingSchedule._id))}>Delete Schedule</button>
              <button type="button" className="active-schedules-edit-cancel" onClick={closeEdit} disabled={isSaving}>Cancel</button>
              <button type="submit" className="active-schedules-edit-save" disabled={isSaving}>{isSaving ? 'Saving...' : 'Save Changes'}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
