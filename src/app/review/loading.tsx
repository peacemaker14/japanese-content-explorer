export default function ReviewLoading() {
  return <section className="review-screen" aria-busy="true" aria-label="Loading local review">
    <p role="status">Loading local review…</p>
    <div className="skeleton skeleton-heading" aria-hidden="true" />
    <div className="skeleton skeleton-filters" aria-hidden="true" />
    <div className="skeleton skeleton-title" aria-hidden="true" />
    <div className="skeleton skeleton-line" aria-hidden="true" />
  </section>;
}
