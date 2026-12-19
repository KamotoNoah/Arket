export function StartupError({message}: {message: string}) {
  return <main className="startup">
    <h1>Wallet unavailable</h1>
    <p role="alert">{message}</p>
    <button className="button button-primary" onClick={() => location.reload()}>Retry</button>
  </main>;
}
