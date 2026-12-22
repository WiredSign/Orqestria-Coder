/**
 * What the Report a Problem window (assets/problemReport.html) may do: read the report as it will be
 * sent with its texts, send it with the person's note, and close. Nothing else reaches the shell.
 */
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('orqestriaReport', {
  load: (): Promise<unknown> => ipcRenderer.invoke('problem-report-load'),
  send: (note: string): Promise<unknown> => ipcRenderer.invoke('problem-report-send', typeof note === 'string' ? note : ''),
  close: () => ipcRenderer.send('problem-report-close'),
});
