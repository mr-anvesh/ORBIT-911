'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import styles from './page.module.css';

export default function AdminLoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const checkSession = async () => {
      try {
        const res = await fetch('/api/admin-auth/session', { cache: 'no-store' });
        if (res.ok) {
          router.replace('/admin');
        }
      } catch {
        // no-op
      }
    };

    checkSession();
  }, [router]);

  const handleSubmit = async (event) => {
    event.preventDefault();
    setLoading(true);
    setError('');

    try {
      const res = await fetch('/api/admin-auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });

      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Login failed');
        return;
      }

      router.replace('/admin');
    } catch {
      setError('Unable to login right now. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <Link href="/" className={styles.logo}>
          ORBIT <span className={styles.logoDivider}>/</span> <span className={styles.logoSub}>ADMIN_AUTH</span>
        </Link>
      </header>

      <main className={styles.main}>
        <form className={styles.card} onSubmit={handleSubmit}>
          <h1 className={styles.title}>Admin Console Login</h1>
          <p className={styles.subtitle}>Use admin credentials stored in Supabase.</p>

          <label className={styles.label}>Admin Email</label>
          <input
            className={styles.input}
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="username"
            required
          />

          <label className={styles.label}>Admin Password</label>
          <input
            className={styles.input}
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            required
          />

          {error && <div className={styles.error}>{error}</div>}

          <button className={styles.submit} type="submit" disabled={loading}>
            {loading ? 'Authorizing...' : 'Enter Admin Console'}
          </button>
        </form>
      </main>
    </div>
  );
}
