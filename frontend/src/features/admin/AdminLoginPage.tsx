import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ApiError, apiClient } from '../../api/client';

export function AdminLoginPage() {
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let active = true;
    apiClient
      .getAdminSession()
      .then(() => {
        if (active) {
          navigate('/admin', { replace: true });
        }
      })
      .catch(() => {
        // No active session cookie; remain on login page.
      });

    return () => {
      active = false;
    };
  }, [navigate]);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitting(true);
    setErrorMessage(null);

    try {
      await apiClient.loginAdmin({ email, password });
      navigate('/admin', { replace: true });
    } catch (err) {
      const message =
        err instanceof ApiError || err instanceof Error ? err.message : 'Unable to sign in.';
      setErrorMessage(message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="orbit-shell">
      <header className="orbit-header">
        <Link to="/" className="orbit-brand">
          ORBIT <span className="orbit-brand-sub">/ ADMIN_AUTH</span>
        </Link>
        <nav className="orbit-nav">
          <Link to="/">Caller Intake</Link>
        </nav>
      </header>

      <main className="orbit-main" style={{ maxWidth: '460px' }}>
        <form className="orbit-card" onSubmit={handleSubmit}>
          <h1 className="orbit-title">Dispatcher Console Login</h1>
          <p className="orbit-subtitle">
            Authenticates via HttpOnly RS256 session cookies on the ORBIT API Gateway.
          </p>

          {errorMessage && (
            <div className="orbit-error" role="alert">
              {errorMessage}
            </div>
          )}

          <div className="orbit-field">
            <label className="orbit-label" htmlFor="admin-email">
              Email
            </label>
            <input
              id="admin-email"
              className="orbit-input"
              type="email"
              autoComplete="username"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>

          <div className="orbit-field">
            <label className="orbit-label" htmlFor="admin-password">
              Password
            </label>
            <input
              id="admin-password"
              className="orbit-input"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>

          <button type="submit" className="orbit-button" disabled={submitting}>
            {submitting ? 'Signing In...' : 'Enter Dispatcher Console'}
          </button>
        </form>
      </main>
    </div>
  );
}
