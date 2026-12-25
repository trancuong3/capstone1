export function NavigationFeedbackBar() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-x-0 top-0 z-50 h-1 overflow-hidden bg-sky/70"
    >
      <div className="viread-nav-progress-bar h-full w-1/3 rounded-full bg-primary motion-reduce:w-full motion-reduce:animate-none" />
    </div>
  );
}
