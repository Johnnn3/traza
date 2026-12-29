export default function Loading() {
  return (
    <div role="status" aria-label="Loading" className="animate-pulse space-y-5">
      <div className="h-9 w-56 rounded-control bg-sunken" />
      <div className="h-36 rounded-panel bg-sunken" />
      <div className="h-80 rounded-panel bg-sunken" />
    </div>
  );
}
