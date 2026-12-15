import {desktopShell} from "../installed";
import {discreetAlerts,keepRunning} from "../installed-settings";
import {Section} from "./controls";

export function InstalledSettings(){
  const tray=keepRunning.use(),discreet=discreetAlerts.use();
  return <Section title="On this device">
    {desktopShell&&<>
      <label className="checkbox-field">
        <input type="checkbox" checked={tray.enabled} aria-describedby="tray-help"
          onChange={event=>keepRunning.set(event.target.checked)}/>
        Keep Arket running in the background
      </label>
      <p className="caption" id="tray-help">Closing the window leaves Arket in the system tray. Your wallet still locks on schedule. Choose Quit Arket to stop it.</p>
      {tray.error&&<p role="status" className="caption">{tray.error}</p>}
    </>}
    <label className="checkbox-field">
      <input type="checkbox" checked={discreet.enabled} aria-describedby="discreet-help"
        onChange={event=>discreetAlerts.set(event.target.checked)}/>
      Discreet notifications
    </label>
    <p className="caption" id="discreet-help">Hide portraits and the type of trade update in system notifications.</p>
    {discreet.error&&<p role="status" className="caption">{discreet.error}</p>}
  </Section>;
}
