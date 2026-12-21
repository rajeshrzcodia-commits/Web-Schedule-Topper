import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { Outlet, useNavigate, useLocation } from 'react-router-dom';
import { LogOut, Moon, Sun } from 'lucide-react';
import logo from '../assets/logo.png';
import { ROUTES } from '../config/routes';
import { useAuth } from '../context/AuthContext';
import './DashboardLayout.css';

const ROUTE_TITLES = {
  '/dashboard': { title: 'New Check', subtitle: 'Schedule a new uptime check for your website.' },
  '/dashboard/new-check': { title: 'New Check', subtitle: 'Schedule a new uptime check for your website.' },
  '/dashboard/live-monitor': { title: 'Live Monitor', subtitle: 'Real-time status of your scheduled checks.' },
  '/dashboard/edit-profile': { title: 'Edit Profile', subtitle: 'Update your account details.' },
  '/dashboard/active-schedules': { title: 'Active Schedules', subtitle: 'View and manage your scheduled uptime checks.' },
  '/dashboard/history': { title: 'History', subtitle: 'Track your website scans and alert logs.' },
  '/dashboard/alert-config': { title: 'Alert Config', subtitle: 'Configure alert notifications for your scheduled checks.' },
  '/dashboard/billing': { title: 'Plans & Billing', subtitle: 'Choose a plan and manage your site limit.' },
};

const MENU = [
  { key: 'new-check', label: 'New Check', route: '/dashboard' },
  { key: 'live-monitor', label: 'Live Monitor', route: '/dashboard/live-monitor' },
  { key: 'active-schedules', label: 'Active Schedules', route: '/dashboard/active-schedules' },
  { key: 'history', label: 'History', route: '/dashboard/history' },
  { key: 'alert-config', label: 'Alert Config', route: '/dashboard/alert-config' },
  { key: 'billing', label: 'Plans', route: '/dashboard/billing' },
];

export default function DashboardLayout() {
  const navigate = useNavigate();
  const location = useLocation();
  const { user, loading, logout } = useAuth();
  const [open, setOpen] = useState(false);
  const [theme, setTheme] = useState('light');

  useLayoutEffect(() => {
    try {
      const savedTheme = window.localStorage.getItem('dashboard-theme');
      if (savedTheme === 'light' || savedTheme === 'dark') {
        setTheme(savedTheme);
      }
    } catch {
      // Storage may be unavailable in private or restricted browsing contexts.
    }
  }, []);

  // Isolated global search bar state — dedicated, separate hooks so there is
  // zero cross-field or cross-search state leakage.
  const [globalSearchQuery, setGlobalSearchQuery] = useState('');
  const [searchDropdownOpen, setSearchDropdownOpen] = useState(false);
  const [selectedFilter, setSelectedFilter] = useState(null);

  // Source list for the dropdown (populated by the Active Schedules view).
  const [availableSchedules, setAvailableSchedules] = useState([]);

  // Active sliding indicator pill state
  const navRef = useRef(null);
  const [indicator, setIndicator] = useState({ left: 0, width: 0 });

  const routeInfo = ROUTE_TITLES[location.pathname] || { title: 'Dashboard', subtitle: '' };

  const isActiveRoute = (route) => {
    if (route === '/dashboard') {
      return location.pathname === '/dashboard' || location.pathname.startsWith('/dashboard/new-check');
    }
    return location.pathname === route;
  };

  // Page-transition safety: never carry search/filter state across routes so
  // switching pages during or after filtering never causes stale filters,
  // blank views, or cross-page filter errors.
  useEffect(() => {
    setGlobalSearchQuery('');
    setSearchDropdownOpen(false);
    setSelectedFilter(null);
  }, [location.pathname]);

  // Keep the indicator aligned to the active item as routes and available
  // navigation space change. Coordinates are relative to its containing pill.
  useLayoutEffect(() => {
    const updateIndicator = () => {
      if (!navRef.current) {
        return;
      }
      const pill = navRef.current.querySelector('.dashboard-nav-pill');
      const activeItem = pill?.querySelector('.dashboard-nav-item-active');
      if (pill && activeItem) {
        const rect = activeItem.getBoundingClientRect();
        const pillRect = pill.getBoundingClientRect();
        setIndicator({
          left: rect.left - pillRect.left,
          width: rect.width,
        });
      } else {
        setIndicator({ left: 0, width: 0 });
      }
    };

    updateIndicator();
    const observer = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(updateIndicator)
      : null;
    if (observer && navRef.current) {
      observer.observe(navRef.current);
      const pill = navRef.current.querySelector('.dashboard-nav-pill');
      if (pill) { observer.observe(pill); }
    }
    window.addEventListener('resize', updateIndicator);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updateIndicator);
    };
  }, [location.pathname]);

  const handleClickOutside = useCallback((e) => {
    const container = document.querySelector('.dashboard-header');
    const isOutside = container && !container.contains(e.target);
    if (isOutside) {
      setOpen(false);
      setSearchDropdownOpen(false);
    }
  }, []);

  const handleKeyDown = useCallback((e) => {
    if (e.key === 'Escape') {
      setSearchDropdownOpen(false);
    }
  }, []);

  useEffect(() => {
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [handleClickOutside, handleKeyDown]);

  const handleLogout = useCallback(async () => {
    await logout();
    navigate('/login', { replace: true });
  }, [logout, navigate]);

  const avatar = user
    ? user.name ? user.name.charAt(0).toUpperCase() : 'U'
    : '';

  // While auth is still loading, render a minimal shell.
  if (loading) {
    return (
      <div className="dashboard" data-theme={theme}>
        <header className="dashboard-header">
          <div className="dashboard-header-branding">
            <h1 className="dashboard-title">{routeInfo.title}</h1>
            {routeInfo.subtitle && (
              <p className="dashboard-subtitle">{routeInfo.subtitle}</p>
            )}
          </div>
        </header>
        <main className="dashboard-content">
          <div style={{ padding: '40px 48px', color: 'var(--muted)', fontSize: 14 }}>
            Loading session…
          </div>
        </main>
      </div>
    );
  }

  const handleSearchChange = (e) => {
    const value = e.target.value || '';
    setGlobalSearchQuery(value);
    setSearchDropdownOpen(true);
    // Typing or clearing always returns to live-query mode and restores all
    // items; a selected filter is cleared on any input change.
    setSelectedFilter(null);
  };

  const handleSearchFocus = () => {
    setSearchDropdownOpen(true);
  };

  const handleClearSearch = (e) => {
    e.stopPropagation();
    setGlobalSearchQuery('');
    setSelectedFilter(null);
    setSearchDropdownOpen(false);
  };

  const handleSelectSearchItem = (e, item) => {
    // preventDefault keeps the input focused so the click still fires normally
    // (click events are never blocked).
    e.preventDefault();
    setGlobalSearchQuery(item.name || '');
    setSelectedFilter(item);
    setSearchDropdownOpen(false);
  };

  const toggleTheme = () => {
    const nextTheme = theme === 'light' ? 'dark' : 'light';
    setTheme(nextTheme);
    try {
      window.localStorage.setItem('dashboard-theme', nextTheme);
    } catch {
      // Keep the in-memory theme working if browser storage is unavailable.
    }
  };

  const queryLower = (globalSearchQuery || '').toLowerCase();
  const dropdownOptions = queryLower === ''
    ? []
    : availableSchedules.filter((s) => {
        if (!s) {return false;}
        const name = String(s.name || '').toLowerCase();
        const url = String(s.url || '').toLowerCase();
        return name.includes(queryLower) || url.includes(queryLower);
      });

  return (
    <div className="dashboard" data-theme={theme}>
      <header className="dashboard-header">
        <div className="dashboard-navbar">
          <div className="dashboard-brand" onClick={() => navigate('/dashboard')}>
            {logo && (
              <span className="dashboard-brand-logo">
                <img
                  src={logo}
                  alt="Web Schedule Topper"
                  onError={(e) => {
                    e.currentTarget.parentElement.style.display = 'none';
                  }}
                />
              </span>
            )}
            <div className="dashboard-brand-name">
              <span className="dashboard-brand-line-1">Web Schedule</span>
              <span className="dashboard-brand-line-2">Topper</span>
            </div>
          </div>
          <nav className="dashboard-nav" ref={navRef}>
            <div className="dashboard-nav-pill">
              <div
                className="dashboard-nav-indicator"
                style={{ transform: `translateX(${indicator.left}px)`, width: indicator.width }}
              />
              {MENU.map((item) => {
                const active = isActiveRoute(item.route);
                return (
                  <button
                    key={item.key}
                    type="button"
                    className={`dashboard-nav-item ${active ? 'dashboard-nav-item-active' : ''}`}
                    onClick={() => navigate(item.route)}
                    aria-pressed={active}
                  >
                    <span className="dashboard-nav-label">{item.label}</span>
                  </button>
                );
              })}
            </div>
          </nav>
          <div className="dashboard-header-actions">
            <div className="dashboard-search-wrapper">
              <input
                type="text"
                placeholder="Search schedules, URLs..."
                className="dashboard-search-input"
                value={globalSearchQuery || ''}
                onChange={handleSearchChange}
                onFocus={handleSearchFocus}
              />
              {(globalSearchQuery || selectedFilter) && (
                <button
                  type="button"
                  className="dashboard-search-clear"
                  onClick={handleClearSearch}
                  aria-label="Clear search"
                >
                  Clear
                </button>
              )}
              {searchDropdownOpen && (
                <div className="dashboard-search-dropdown">
                  {globalSearchQuery.length > 0 ? (
                    dropdownOptions.length > 0 ? (
                      dropdownOptions.map((item, index) => (
                        <div
                          key={item.id || item.url || index}
                          className="dashboard-search-dropdown-item"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => handleSelectSearchItem(e, item)}
                        >
                          <div className="dashboard-search-dropdown-item-name">
                            {item.name}
                          </div>
                          <div className="dashboard-search-dropdown-item-url">
                            {item.url}
                          </div>
                        </div>
                      ))
                    ) : (
                      <div className="dashboard-search-dropdown-empty">
                        No matching schedules or URLs
                        {location.pathname !== ROUTES.ACTIVE_SCHEDULES &&
                          location.pathname !== '/dashboard/live-monitor' && (
                          <div className="dashboard-search-dropdown-nav">
                            <button
                              type="button"
                              className="dashboard-search-dropdown-nav-link"
                              onClick={(e) => {
                                e.stopPropagation();
                                setSearchDropdownOpen(false);
                                navigate(ROUTES.ACTIVE_SCHEDULES);
                              }}
                            >
                              Go to Active Schedules
                            </button>
                          </div>
                        )}
                      </div>
                    )
                  ) : (
                    <div className="dashboard-search-dropdown-empty">
                      Type a schedule name or URL to search
                    </div>
                  )}
                </div>
              )}
            </div>
            <button
              type="button"
              className="dashboard-theme-toggle"
              onClick={toggleTheme}
              aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} mode`}
              aria-pressed={theme === 'dark'}
              title={`Switch to ${theme === 'light' ? 'dark' : 'light'} mode`}
            >
              {theme === 'light' ? <Moon size={16} aria-hidden="true" /> : <Sun size={16} aria-hidden="true" />}
            </button>
            {user ? (
              <div
                className="dashboard-user-dropdown"
                onClick={(e) => {
                  e.stopPropagation();
                  setSearchDropdownOpen(false);
                  setOpen((prev) => !prev);
                }}
              >
                <div className="dashboard-user-avatar">{avatar}</div>
                <span className="dashboard-user-name">{user.name}</span>
                <span className="dashboard-dropdown-chevron">{open ? '▲' : '▼'}</span>
              </div>
            ) : (
              <button
                type="button"
                className="dashboard-btn-login"
                onClick={() => navigate('/login')}
              >
                Login
              </button>
            )}
            {user && open && (
              <div className="dashboard-dropdown-menu">
                <div
                  className="dashboard-dropdown-item"
                  onClick={() => {
                    setOpen(false);
                    navigate('/dashboard/edit-profile');
                  }}
                >
                  <span className="dashboard-dropdown-label">Edit Profile</span>
                </div>
                <div className="dashboard-dropdown-divider" />
                <div
                  className="dashboard-dropdown-item dashboard-dropdown-item-logout"
                  onClick={handleLogout}
                  aria-label="Logout"
                >
                  <LogOut size={16} strokeWidth={2} className="dashboard-nav-icon" />
                  <span className="dashboard-dropdown-label">Logout</span>
                </div>
              </div>
            )}
          </div>
        </div>
      </header>
        <main className="dashboard-content">
          <div className="dashboard-page-heading">
            <h1 className="dashboard-page-title">{routeInfo.title}</h1>
            {routeInfo.subtitle && (
              <p className="dashboard-page-subtitle">{routeInfo.subtitle}</p>
            )}
          </div>
          <Outlet
            context={{
              user,
              globalSearchQuery,
              setGlobalSearchQuery,
              searchDropdownOpen,
              setSearchDropdownOpen,
              selectedFilter,
              setSelectedFilter,
              availableSchedules,
              setAvailableSchedules,
            }}
          />
        </main>
    </div>
  );
}
