import { install, useInstallation } from "../installation";
import { Button, Section } from "./controls";

export function InstallAction() {
  const state = useInstallation();
  if (state === "installed") return <p role="status">Open Arket from your apps.</p>;
  if (state === "failed") return <p role="status">The install prompt closed. Try your browser’s menu.</p>;
  if (typeof state === "string") return null;
  return <Button onClick={() => void install()}>Install Arket</Button>;
}

export function WebInstall() {
  const state = useInstallation();
  if (state === "hidden" || state === "installed") return null;
  return <Section title="Web app" description="Open Arket from your home screen or desktop. Back up your wallet first. Some devices keep app and browser data separate.">
    <InstallAction />
    <a className="button button-quiet" href="#help/start/install">Installation instructions</a>
  </Section>;
}
