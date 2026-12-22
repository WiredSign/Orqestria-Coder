/**
 * Every text of the shell's menus, dialogs and notices, in the language the person last used in
 * Orqestria (the runtime's `/api/shell/state`), English when it is not one of the three.
 */
import { isLocale, m, type Locale } from '@orqestria/i18n';

export interface ShellTexts {
  activity: { running: string; waiting: string; browser: string; voice: string; empty: string; unavailable: string };
  remoteConnected: (count: number) => string;
  remoteDisconnect: string;
  open: string;
  openAtLogin: string;
  attached: string;
  quit: string;
  quitBusyMessage: string;
  quitBusyDetail: string;
  quitAnyway: string;
  cancel: string;
  updateReadyMessage: string;
  updateReadyDetail: string;
  updateQuitOpen: string;
  updateFailed: string;
  /** The signed app's own update (selfUpdate.ts): ready, the notice's text, and the start screen while it restarts. */
  updateReadyTitle: (version: string) => string;
  updateRestartDetail: string;
  updateRestarting: (version: string) => string;
  /** The Linux app that cannot replace its own AppImage: the checked one waits in Downloads. */
  updateSavedMessage: (version: string) => string;
  updateSavedDetail: (file: string) => string;
  showInFolder: string;
  startFailed: string;
  tryAgain: string;
  moveMessage: string;
  moveDetail: string;
  move: string;
  notNow: string;
  /** "Version 0.5.760" in the menu bar icon's menu. */
  version: (version: string) => string;
  showLog: string;
  /** Report a Problem… in the menus, and the button under the shell's own error messages (problemReport.ts). */
  reportProblem: string;
  ok: string;
  /** The Report a Problem window (assets/problemReport.html). */
  /** The notice when a problem this machine reported is fixed (reportStatus.ts). */
  reportFixedTitle: string;
  reportFixedBody: (version: string) => string;
  reportFixedUpdate: (version: string) => string;
  report: { title: string; lead: string; noteLabel: string; noteHint: string; previewLabel: string; send: string; sending: string; sentTitle: string; sentBody: string; reference: (reference: string) => string; failed: string; close: string; cancel: string };
  /** The start screen's label for screen readers (assets/splash.html). */
  loading: string;
  /** The window's page while an Orqestria it showed is gone (statusPage.ts). */
  stopped: string;
  stoppedDetail: string;
  /** Check for Updates in the menu bar and what it says (main.ts). */
  updateLatest: string;
  updateAvailable: (version: string) => string;
  /** A newer version past the licence's updates (perpetual licence design), and its button. */
  renewAvailable: (version: string) => string;
  renew: string;
  download: string;
  whatsNew: string;
  later: string;
  updateUnreachable: string;
  /** The notice about a newer app, under "Orqestria 0.5.790 is available." */
  updateNotice: string;
  recheck: string;
  wslMissingMessage: string;
  wslMissingDetail: string;
  wslRebootMessage: string;
  wslInstall: string;
  wslInstalledMessage: string;
  restartNow: string;
  wslWindowsVersionMessage: string;
  wslWindowsVersionDetail: string;
  wslVirtualizationMessage: string;
  wslVirtualizationDetail: string;
  wslVirtualizationGuide: string;
  wslArchMismatch: string;
  wslConflictMessage: string;
  wslDiskSpaceMessage: string;
  /** The menu bar's menus and items (appMenu.ts). */
  menu: {
    settings: string; checkUpdates: string; downloadUpdate: (version: string) => string; renewUpdates: string;
    about: string; hide: string; hideOthers: string; showAll: string;
    edit: string; undo: string; redo: string; cut: string; copy: string; paste: string; selectAll: string;
    view: string; reload: string; actualSize: string; zoomIn: string; zoomOut: string; fullScreen: string; developerTools: string;
    window: string; minimize: string; close: string;
  };
}

export function shellTexts(language: string): ShellTexts {
  const o = { locale: (isLocale(language) ? language : 'en') as Locale };
  return {
    activity: { running: m.macshell_activity_running({}, o), waiting: m.macshell_activity_waiting({}, o), browser: m.macshell_activity_browser({}, o), voice: m.macshell_activity_voice({}, o), empty: m.macshell_activity_empty({}, o), unavailable: m.macshell_activity_unavailable({}, o) },
    remoteConnected: (count) => m.macshell_remote_connected({ count }, o),
    remoteDisconnect: m.macshell_remote_disconnect({}, o),
    open: m.macshell_open({}, o),
    openAtLogin: m.macshell_open_at_login({}, o),
    attached: m.macshell_attached({}, o),
    quit: m.macshell_quit({}, o),
    quitBusyMessage: m.macshell_quit_busy_message({}, o),
    quitBusyDetail: m.macshell_quit_busy_detail({}, o),
    quitAnyway: m.macshell_quit_anyway({}, o),
    cancel: m.macshell_cancel({}, o),
    updateReadyMessage: m.macshell_update_ready_message({}, o),
    updateReadyDetail: m.macshell_update_ready_detail({}, o),
    updateQuitOpen: m.macshell_update_quit_open({}, o),
    updateFailed: m.macshell_update_failed({}, o),
    updateReadyTitle: (version) => m.macshell_update_ready_title({ version }, o),
    updateRestartDetail: m.macshell_update_restart_detail({}, o),
    updateRestarting: (version) => m.macshell_update_restarting({ version }, o),
    updateSavedMessage: (version) => m.macshell_update_saved_message({ version }, o),
    updateSavedDetail: (file) => m.macshell_update_saved_detail({ file }, o),
    showInFolder: m.macshell_show_in_folder({}, o),
    startFailed: m.macshell_start_failed({}, o),
    tryAgain: m.macshell_try_again({}, o),
    moveMessage: m.macshell_move_message({}, o),
    moveDetail: m.macshell_move_detail({}, o),
    move: m.macshell_move({}, o),
    notNow: m.macshell_not_now({}, o),
    version: (version) => m.macshell_version({ version }, o),
    showLog: m.macshell_show_log({}, o),
    reportProblem: m.macshell_report_problem({}, o),
    ok: m.macshell_ok({}, o),
    reportFixedTitle: m.macshell_report_fixed_title({}, o),
    reportFixedBody: (version) => m.macshell_report_fixed_body({ version }, o),
    reportFixedUpdate: (version) => m.macshell_report_fixed_update({ version }, o),
    report: {
      title: m.macshell_report_title({}, o),
      lead: m.macshell_report_lead({}, o),
      noteLabel: m.macshell_report_note_label({}, o),
      noteHint: m.macshell_report_note_hint({}, o),
      previewLabel: m.macshell_report_preview_label({}, o),
      send: m.macshell_report_send({}, o),
      sending: m.macshell_report_sending({}, o),
      sentTitle: m.macshell_report_sent_title({}, o),
      sentBody: m.macshell_report_sent_body({}, o),
      reference: (reference) => m.macshell_report_reference({ reference }, o),
      failed: m.macshell_report_failed({}, o),
      close: m.macshell_report_close({}, o),
      cancel: m.macshell_cancel({}, o),
    },
    loading: m.common_loading({}, o),
    stopped: m.macshell_stopped({}, o),
    stoppedDetail: m.macshell_stopped_detail({}, o),
    updateLatest: m.macshell_update_latest({}, o),
    updateAvailable: (version) => m.macshell_update_available({ version }, o),
    renewAvailable: (version) => m.macshell_renew_available({ version }, o),
    renew: m.macshell_renew({}, o),
    download: m.macshell_download({}, o),
    whatsNew: m.macshell_whats_new({}, o),
    later: m.macshell_later({}, o),
    updateUnreachable: m.macshell_update_unreachable({}, o),
    updateNotice: m.macshell_update_notice({}, o),
    recheck: m.macshell_recheck({}, o),
    wslMissingMessage: m.macshell_wsl_missing_message({}, o),
    wslMissingDetail: m.macshell_wsl_missing_detail({}, o),
    wslRebootMessage: m.macshell_wsl_reboot_message({}, o),
    wslInstall: m.macshell_wsl_install({}, o),
    wslInstalledMessage: m.macshell_wsl_installed_message({}, o),
    restartNow: m.macshell_restart_now({}, o),
    wslWindowsVersionMessage: m.macshell_wsl_windows_version_message({}, o),
    wslWindowsVersionDetail: m.macshell_wsl_windows_version_detail({}, o),
    wslVirtualizationMessage: m.macshell_wsl_virtualization_message({}, o),
    wslVirtualizationDetail: m.macshell_wsl_virtualization_detail({}, o),
    wslVirtualizationGuide: m.macshell_wsl_virtualization_guide({}, o),
    wslArchMismatch: m.macshell_wsl_arch_mismatch({}, o),
    wslConflictMessage: m.macshell_wsl_conflict_message({}, o),
    wslDiskSpaceMessage: m.macshell_wsl_disk_space_message({}, o),
    menu: {
      settings: m.macshell_menu_settings({}, o),
      checkUpdates: m.macshell_menu_check_updates({}, o),
      downloadUpdate: (version) => m.macshell_menu_download_update({ version }, o),
      renewUpdates: m.macshell_menu_renew_updates({}, o),
      about: m.macshell_menu_about({}, o),
      hide: m.macshell_menu_hide({}, o),
      hideOthers: m.macshell_menu_hide_others({}, o),
      showAll: m.macshell_menu_show_all({}, o),
      edit: m.macshell_menu_edit({}, o),
      undo: m.macshell_menu_undo({}, o),
      redo: m.macshell_menu_redo({}, o),
      cut: m.macshell_menu_cut({}, o),
      copy: m.macshell_menu_copy({}, o),
      paste: m.macshell_menu_paste({}, o),
      selectAll: m.macshell_menu_select_all({}, o),
      view: m.macshell_menu_view({}, o),
      reload: m.macshell_menu_reload({}, o),
      actualSize: m.macshell_menu_actual_size({}, o),
      zoomIn: m.macshell_menu_zoom_in({}, o),
      zoomOut: m.macshell_menu_zoom_out({}, o),
      fullScreen: m.macshell_menu_full_screen({}, o),
      developerTools: m.macshell_menu_developer_tools({}, o),
      window: m.macshell_menu_window({}, o),
      minimize: m.macshell_menu_minimize({}, o),
      close: m.macshell_menu_close({}, o),
    },
  };
}
