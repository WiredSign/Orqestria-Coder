// Report a Problem: shows the report exactly as it will be sent, takes an optional note, sends it once.
// Every text comes from the shell (main.ts `problem-report-load`), in the person's language.
const bridge = window.orqestriaReport;
const $ = (id) => document.getElementById(id);
const status = $('status');
const send = $('send');
const cancel = $('cancel');

function say(text, error) {
  status.textContent = text;
  status.classList.toggle('is-error', Boolean(error));
}

bridge.load().then((data) => {
  const t = data.texts;
  document.title = t.title;
  $('title').textContent = t.title;
  $('lead').textContent = t.lead;
  $('note-label').textContent = t.noteLabel;
  $('note-hint').textContent = t.noteHint;
  $('preview-label').textContent = t.previewLabel;
  $('preview').textContent = data.text;
  send.textContent = t.send;
  cancel.textContent = t.cancel;
  cancel.addEventListener('click', () => bridge.close());
  send.addEventListener('click', async () => {
    send.disabled = true;
    say(t.sending, false);
    const result = await bridge.send($('note').value);
    if (result && result.ok) {
      // The form gives way to a confirmation the person cannot miss.
      $('done-title').textContent = t.sentTitle;
      $('done-body').textContent = t.sentBody;
      $('done-reference').textContent = t.reference;
      $('form').hidden = true;
      $('done').hidden = false;
      cancel.textContent = t.close;
      send.hidden = true;
      cancel.focus();
    } else {
      say(t.failed, true);
      send.disabled = false;
    }
  });
  $('note').focus();
});
