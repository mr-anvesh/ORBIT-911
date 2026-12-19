import CallButton from '@/components/CallButton';
import Link from 'next/link';
import styles from './page.module.css';

export default function HomePage() {
  return (
    <div className={styles.page}>
      {/* Grain overlay */}
      <div className={styles.grain} aria-hidden="true" />

      {/* Header */}
      <header className={styles.header}>
        <div className={styles.logo}>
          ORBIT <span className={styles.logoDivider}>/</span> <span className={styles.logoSub}>EMERGENCY_DISPATCH</span>
        </div>
        <nav className={styles.headerNav}>
          <Link href="/admin" className={styles.adminLink} id="admin-link">
            Admin Console
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <path d="M7 17l9.2-9.2M17 17V7H7" />
            </svg>
          </Link>
        </nav>
      </header>

      {/* Main – two-column asymmetric */}
      <main className={styles.main}>
        {/* Left: Hero copy */}
        <div className={styles.heroCol}>
          <div className={styles.badge}>
            <span className={styles.badgeDot} />
            <span>AI-Powered · Real-Time Dispatch</span>
          </div>

          <h1 className={styles.title}>
            Emergency<br />
            <span className={styles.titleNum}>911</span><br />
            Dispatch
          </h1>

          <div className={styles.rule} />

          <p className={styles.subtitle}>
            Speak naturally — our AI operator captures every detail, classifies severity, and routes the right services instantly.
          </p>

          {/* Feature list */}
          <ul className={styles.featureList}>
            {[
              { icon: '🎙️', label: 'Voice AI analysis' },
              { icon: '🧠', label: 'Gemini AI classification' },
              { icon: '🚑', label: 'Instant multi-service dispatch' },
            ].map(f => (
              <li key={f.label} className={styles.featureItem}>
                <span className={styles.featureIcon}>{f.icon}</span>
                <span>{f.label}</span>
              </li>
            ))}
          </ul>
        </div>

        {/* Right: Call button */}
        <div className={styles.callCol}>
          <CallButton />
        </div>
      </main>
    </div>
  );
}
