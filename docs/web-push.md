# Browser alerts when Arket is closed

Web Push is optional. An unlocked wallet can subscribe its current browser to
private trade updates. The coordinator sends an empty wake-up and the browser
shows a generic alert. The user still has to unlock Arket and check the trade.
A wake-up grants no authority to fund a sale, mark payment or release bitcoin.

Arket offers browser push on the HTTPS site only. It never subscribes from
the companion onion site. This works independently of Telegram. Arket’s
native apps keep their existing notification paths. The browser needs a working
vendor push service. On iPhone and iPad, use the [Home Screen web app](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).
Delivery is best effort. Revoked permissions, OS restrictions, outages and
delays can prevent an alert from appearing.

## Enable on the coordinator

1. Use a dedicated [VAPID key](https://www.rfc-editor.org/rfc/rfc8292.html)
   per deployment. Create it once outside the checkout as the coordinator
   service user, in a private directory. Keep it across restarts.

   ```sh
   umask 077
   openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out arket-web-push.pem
   ```

2. Put the PKCS#8 PEM file where the service can read it with mode 0600 or
   0400. Set both variables in the coordinator environment or its private
   `-env-file`. Choose a contact address suitable for disclosure to providers.

   ```sh
   ARKET_WEB_PUSH_KEY_FILE=/run/secrets/arket-web-push.pem
   ARKET_WEB_PUSH_CONTACT=mailto:alerts@example.org
   ```

3. Restart the coordinator with its normal service relays. The optional
   [schema](../server/internal/store/web_push.sql) installs on an existing or
   fresh database. The service role needs permission to create the Web Push
   tables, sequence and indexes in `arket_v1`. No financial table is altered.
   With both settings absent there is no Web Push database setup, poller or
   outbound delivery. Fixtures and isolated acceptance reject live push settings.

4. Allow direct outbound HTTPS on port 443 to the browser push services in use.
   The sender accepts FCM (`fcm.googleapis.com`), Mozilla
   (`updates.push.services.mozilla.com`), Apple (`web.push.apple.com`) and
   regional Windows notification hosts (`wns*.notify.windows.com`). It checks
   the destination again before delivery, refuses private network peers, and
   never follows redirects or uses a proxy.

5. Test with a disposable trade. Enable browser alerts from Trade updates,
   close the app and have the other participant send a message. Confirm that
   the alert reveals no trade details and that opening it requires the usual
   wallet access. Disable the subscription. Later messages should produce no
   new browser pushes. An already accepted alert may still arrive.

## Data and revocation

The coordinator stores the endpoint with the wallet’s coordination account
and uses existing authenticated recovery bindings and the original event
audience to select private alerts. Only the account can change that binding.
A device can belong to one account at a time and an account can have five
active browser subscriptions. Consent expires after 30 days. Unlocking the
wallet during the last seven days can renew the subscription. Renewal cannot
recreate a removed or expired subscription.
Changing the VAPID key invalidates old subscriptions on startup. Stop all
instances before rotation and have users enable browser alerts again.

Treat the endpoint as a secret. Protect database backups and avoid logging SQL
parameters. The provider sees the endpoint, timing, sender IP, application
public key and operator contact address. The delivery service also sees the
browser or device connection, including its network address. These can link a
device to Arket and reveal activity patterns. [Firefox on Android](https://support.mozilla.org/en-US/kb/push-notifications-firefox)
can use both Mozilla and Google for delivery. The [empty POST](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers)
contains no chat, amount, account, trade ID, wallet key or permission to act.
The signed delivery credential is reused across endpoints at the same provider.
The sender requests a five-minute lifetime and coalesces bursts. Transport
failures and temporary provider errors get at most three normal delivery
attempts. HTTP 404 or 410 removes the subscription.

The coordinator resumes from committed events after a restart. It can duplicate a wake-up after an interrupted delivery. While push
is disabled the coordinator does no delivery or cleanup. Expired subscriptions
are discarded on re-enabling. To permanently remove stored destinations when
retiring this service, stop delivery and remove the rows from
`arket_v1.web_push_subscriptions`. Participant links cascade with them.
