// The start screen's label for screen readers comes from the shell (texts.ts `loading`), in the person's language;
// while the app restarts into an update it also says so below the wordmark (main.ts `restartToUpdate`).
const query = new URLSearchParams(location.search);
document.getElementById('cai-splash').setAttribute('aria-label', query.get('label') ?? '');
const caption = query.get('caption');
if (caption) {
  const line = document.getElementById('cai-splash-caption');
  line.textContent = caption;
  line.hidden = false;
}
