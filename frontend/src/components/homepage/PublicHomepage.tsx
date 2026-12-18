import Link from "next/link";
import styles from "./PublicHomepage.module.css";

export default function PublicHomepage({ requestAccessUrl }: { requestAccessUrl?: string }) {
  return (
    <div className={styles.page}>
      <a className={styles.skipLink} href="#main">Skip to content</a>
      <div className={styles.masthead}>
        <header className={`${styles.header} ${styles.sheet}`}>
          <Link href="/" className={styles.wordmark} aria-label="Felix homepage">Felix</Link>
          <Link href="/login" className={styles.loginLink}>Log in</Link>
        </header>
      </div>

      <main id="main" tabIndex={-1}>
        <div className={styles.heroBand}>
          <section className={`${styles.hero} ${styles.sheet}`} aria-labelledby="hero-title">
            <p className={styles.eyebrow}>AI assistant · Private beta</p>
            <h1 id="hero-title" className={styles.headline}>The context that matters,<br />{" "}<span className={styles.headlineAccent}>all in one place.</span></h1>
            <p className={styles.intro}>
              Felix works with Gmail, Google Calendar, and your meetings to help
              you draft replies, keep track of decisions, and follow up.
            </p>
            <div className={styles.actions}>
              {requestAccessUrl ? (
                <a className={styles.primaryLink} href={requestAccessUrl} target="_blank" rel="noopener noreferrer">
                  Request access <span aria-hidden="true">↗</span>
                  <span className="sr-only"> (opens in a new tab)</span>
                </a>
              ) : (
                <Link className={styles.primaryLink} href="/login">Log in to Felix</Link>
              )}
              <a className={styles.secondaryLink} href="#tour">Watch the 30-second tour</a>
            </div>
          </section>
        </div>
        <div className={styles.sheet}>
          <section id="tour" className={styles.tour} aria-labelledby="tour-title">
            <h2 id="tour-title">See Felix in 30 seconds</h2>
            <p id="tour-description" className={styles.tourIntro}>
              One project, one working day: a reply drafted in your voice, context during a call,
              and an answer with its sources. The people and companies in it are fictional.
            </p>
            <div className={styles.tourFrame}>
              <video
                controls
                playsInline
                preload="none"
                poster="/video/felix-launch-poster.jpg"
                aria-describedby="tour-description"
              >
                <source src="/video/felix-launch.mp4" type="video/mp4" />
                Your browser can&apos;t play this video. <a href="/video/felix-launch.mp4">Download it as an MP4</a>.
              </video>
            </div>
          </section>
        </div>
        <div className={styles.sheet}>
          <section className={styles.features} aria-labelledby="features-title">
            <h2 id="features-title">What Felix helps with</h2>
            <dl className={styles.featureList}>
              <div>
                <dt>Email &amp; calendar</dt>
                <dd>Review priority emails, draft replies, and prepare for upcoming meetings.</dd>
              </div>
              <div>
                <dt>Meeting notes</dt>
                <dd>Record a meeting or add your own notes. Get a summary of the discussion, decisions, and action items.</dd>
              </div>
              <div>
                <dt>Follow-ups &amp; projects</dt>
                <dd>Track what you owe and what you’re waiting on. Keep related emails, meetings, and decisions together in a project.</dd>
              </div>
            </dl>
          </section>

          <section className={styles.control} aria-labelledby="control-title">
            <h2 id="control-title">You review before Felix acts.</h2>
            <p>Sending emails and creating calendar events require your approval.
              You can disconnect your Google account at any time.</p>
          </section>
        </div>
      </main>

      <footer className={`${styles.footer} ${styles.sheet}`}>
        <span>© Felix 2026</span>
        <span>Private beta</span>
        <span>
          Film music by <a href="https://ende.app">Sascha Ende</a>,{" "}
          <a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>
        </span>
      </footer>
    </div>
  );
}
