package httpapi

import (
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
	"bufio"
	"context"
	"encoding/json"
	"fiatjaf.com/nostr"
	"fiatjaf.com/nostr/nip44"
	"fiatjaf.com/nostr/nip59"
	"math"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"
)

func nativeConnectionFile(t *testing.T, service nostr.PubKey, relays []string) string {
	t.Helper()
	config, err := json.Marshal(wire.ServiceConnection{
		Coordinator: market.Coordinator, Network: market.Network, Service: service.Hex(), Relays: relays,
	})
	if err != nil {
		t.Fatal(err)
	}
	path := t.TempDir() + "/connection.json"
	if err := os.WriteFile(path, config, 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestNativeStoredMultipartRequestResumesAfterServiceReconnect(t *testing.T) {
	relay, _, _ := strings.Cut(os.Getenv("ARKET_SERVICE_RELAYS"), ",")
	if relay == "" {
		t.Skip("native relay required")
	}
	db, _ := setup(t)
	api := &API{Store: db, Hub: &Hub{}, Fixture: true}
	key := nostr.Generate()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	script := `
const input=globalThis.__ARKET_NATIVE_IDENTITY__;
const {CoordinatorChannel}=await import('./web/src/service.ts');
const {Worker}=await import('node:worker_threads');
const {once}=await import('node:events');
async function wrap(){
  const {parentPort,workerData:{attempt,secret}}=await import('node:worker_threads');
  const {serviceAttemptEvents}=await import('./web/src/service.ts');
  parentPort.postMessage(Array.from(serviceAttemptEvents(attempt,secret)));
}
const c=new CoordinatorChannel(input);
try{
  const started=performance.now();
  // One position beyond the 512-event history page (16,000 base64 characters per part).
  const attempt=c.prepare('configuration',{padding:'x'.repeat(512*12000)});
  if(attempt.seals.length!==513)throw Error('expected a request one part larger than relay history');
  const prepared=performance.now();
  // Stage the offline relay history in parallel, within the real signed
  // lifetime. Only the initial wrappers are independent. The resumed send
  // below uses the original channel, seals and normal dispatch path.
  const width=Math.ceil(attempt.seals.length/4);
  const groups=await Promise.all(Array.from({length:4},async(_,i)=>{
    const seals=attempt.seals.slice(i*width,(i+1)*width);
    const workerData={secret:c.secret,attempt:{seals,route:attempt.route,request:{reply:attempt.request.reply}}};
    const worker=new Worker('('+wrap.toString()+')()',{eval:true,workerData});
    const [events]=await once(worker,'message');
    return events;
  }));
  const events=groups.flat();
  await c.pool.ensureRelay(input.relays[0]);
  for(let i=0;i<events.length;i+=32){
    await Promise.all(events.slice(i,i+32).map(part=>c.pool.publish(input.relays,part,{maxWait:20000})[0]));
  }
  const positions=events.map((event,i)=>({created:event.created_at,seal:attempt.seals[i]}));
  console.log(JSON.stringify({stored:positions.length,prepareMs:prepared-started,wrapAndStoreMs:performance.now()-prepared}));
  await new Promise(resolve=>process.stdin.once('data',resolve));
  // NIP-59 randomizes wrapper times. Replay the oldest positions first so
  // the missing part never waits behind hundreds of redundant signatures.
  const resumed=performance.now();
  attempt.seals=positions.sort((a,b)=>a.created-b.created).map(part=>part.seal);
  attempt.retry=true;
  const result=await c.send(attempt);
  if(result.status!==200)throw Error('no admitted result');
  console.log(JSON.stringify({restored:result.status,resumeMs:performance.now()-resumed}));
}finally{c.close();}`
	cmd := walletfixture.ServiceCommand(ctx, wire.ServiceConnection{
		Coordinator: market.Coordinator, Network: market.Network, Service: key.Public().Hex(), Relays: []string{relay},
	}, script)
	in, _ := cmd.StdinPipe()
	out, _ := cmd.StdoutPipe()
	stderr, _ := os.Create(t.TempDir() + "/stderr")
	defer stderr.Close()
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	scanner := bufio.NewScanner(out)
	if !scanner.Scan() {
		t.Fatal("request did not store", func() string { raw, _ := os.ReadFile(stderr.Name()); return string(raw) }())
	}
	t.Log(scanner.Text())
	channel := api.startServiceChannel(ctx, key, []string{relay})
	// Prove the stored page alone cannot execute the request. The signed
	// expiry and the client's send deadline remain in force during replay.
	for channel.metrics.verified.Load() < 512 && ctx.Err() == nil {
		time.Sleep(10 * time.Millisecond)
	}
	if channel.metrics.verified.Load() != 512 {
		t.Fatal("native bounded catch-up did not complete", channel.metrics.verified.Load())
	}
	if channel.metrics.executions.Load() != 0 {
		t.Fatal("incomplete history executed a request before replay")
	}
	_, _ = in.Write([]byte("go\n"))
	_ = in.Close()
	for scanner.Scan() {
		t.Log(scanner.Text())
	}
	if err := cmd.Wait(); err != nil {
		t.Logf("verified=%d executions=%d", channel.metrics.verified.Load(), channel.metrics.executions.Load())
		t.Fatal(err, func() string { raw, _ := os.ReadFile(stderr.Name()); return string(raw) }())
	}
	if channel.metrics.executions.Load() != 1 {
		t.Fatal("request executed more than once", channel.metrics.executions.Load())
	}
}

// New wrappers can crowd an entire stored page with one logical position.
// Missing positions must be retrieved through the bounded indexed read owner.
func TestNativeReplyGenerationsRecoverMissingPositions(t *testing.T) {
	url := os.Getenv("ARKET_SERVICE_RELAYS")
	if url == "" {
		t.Skip("native relay required")
	}
	url = strings.Split(url, ",")[0]
	// Building and checking 1,138 signed wrappers under -race can consume
	// most of a minute before the client's own recovery deadline even starts.
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	secret := nostr.Generate()
	path := nativeConnectionFile(t, secret.Public(), []string{url})
	cmd := exec.CommandContext(ctx, "node", "web/test/native-reply-recovery.mjs", path)
	cmd.Dir = "../../.."
	in, _ := cmd.StdinPipe()
	defer in.Close()
	out, _ := cmd.StdoutPipe()
	stderr, _ := os.Create(t.TempDir() + "/stderr")
	defer stderr.Close()
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	scanner := bufio.NewScanner(out)
	if !scanner.Scan() {
		raw, _ := os.ReadFile(stderr.Name())
		t.Fatal("missing Chromium reply owner", string(raw))
	}
	var request wire.ServiceRequestHeader
	if err := json.Unmarshal(scanner.Bytes(), &request); err != nil {
		raw, _ := os.ReadFile(stderr.Name())
		t.Fatal("invalid Chromium reply owner", err, string(raw))
	}
	recipient, err := nostr.PubKeyFromHex(request.Reply)
	if err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(map[string]string{"text": strings.Repeat("x", 1<<20)})
	message, err := newServiceMessage(wire.ServiceResponse{Protocol: "arket.service.v1", Network: market.Network, Service: secret.Public().Hex(), Id: request.Id, Operation: string(request.Operation), Digest: serviceRequestDigest(request), Status: 200, Payload: string(payload)}, request.Expires)
	if err != nil {
		t.Fatal(err)
	}
	key, _ := nip44.GenerateConversationKey(recipient, secret)
	writer, err := nostr.RelayConnect(ctx, url, nostr.RelayOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	var work sync.WaitGroup
	capacity := make(chan struct{}, 32)
	started := time.Now()
	// Duplicate the shorter final part so the crowded 1024-event page fits
	// the stock relay’s outbound limit even with the race detector enabled.
	crowded := message.count() - 1
	for i := 0; i < message.count()+1050; i++ {
		index, created := i, nostr.Now()-100
		if i >= message.count() {
			index = crowded
			created = nostr.Now() - 1
		}
		part, _ := json.Marshal(servicePart{message.group, index, message.count(), message.text[index*servicePartChars : min((index+1)*servicePartChars, len(message.text))], message.expires, message.reply})
		rumor := nostr.Event{PubKey: secret.Public(), CreatedAt: nostr.Now(), Kind: serviceKind, Tags: nostr.Tags{{"t", "arket.v1/reply"}}, Content: string(part)}
		rumor.ID = rumor.GetID()
		event, e := nip59.GiftWrap(rumor, recipient, func(text string) (string, error) { return nip44.Encrypt(text, key) }, func(event *nostr.Event) error { return event.Sign(secret) }, func(event *nostr.Event) {
			event.CreatedAt = created
			event.Tags = append(event.Tags, nostr.Tag{"X", replyToken(request.Id, index)})
		})
		if e != nil {
			t.Fatal(e)
		}
		capacity <- struct{}{}
		work.Go(func() {
			defer func() { <-capacity }()
			if e := writer.Publish(ctx, event); e != nil {
				t.Error(e)
			}
		})
	}
	work.Wait()
	if t.Failed() {
		t.FailNow()
	}
	sub, err := writer.Subscribe(ctx, nostr.Filter{Kinds: []nostr.Kind{1059}, Tags: nostr.TagMap{"p": {request.Reply}}, Limit: 1024}, nostr.SubscriptionOptions{MaxWaitForEOSE: math.MaxInt64})
	if err != nil {
		t.Fatal(err)
	}
	rows := 0
page:
	for {
		select {
		case event, ok := <-sub.Events:
			if !ok {
				t.Fatalf("native history subscription closed after %d rows: %v", rows, context.Cause(sub.Context))
			}
			rows++
			tag := event.Tags.Find("X")
			if len(tag) < 2 || tag[1] != replyToken(request.Id, crowded) {
				t.Fatal("fixture did not crowd unique positions")
			}
		case <-sub.EndOfStoredEvents:
			break page
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	sub.Unsub()
	if rows != 1024 {
		t.Fatal("expected one full duplicate page", rows)
	}
	if _, err := in.Write([]byte("go\n")); err != nil {
		t.Fatal(err)
	}
	if !scanner.Scan() || scanner.Text() != "restored unique reply" {
		raw, _ := os.ReadFile(stderr.Name())
		t.Fatalf("Chromium did not recover the unique reply: stdout=%q scan=%v context=%v stderr=%s", scanner.Text(), scanner.Err(), ctx.Err(), raw)
	}
	if !scanner.Scan() {
		t.Fatal("Chromium did not report the recovered reply bounds")
	}
	var bounds struct{ Reads, Events, Bytes int }
	if err := json.Unmarshal(scanner.Bytes(), &bounds); err != nil || bounds.Reads != 1+(message.count()-1+31)/32 || bounds.Events != message.count() || bounds.Bytes > message.count()*serviceEventBytes {
		t.Fatalf("unexpected reply recovery budget: %s", scanner.Text())
	}
	t.Log(scanner.Text())
	if err := in.Close(); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err != nil {
		t.Fatal(err)
	}
	t.Logf("native reply parts=%d wrappers=%d crowded_page=%d relay_eose=true elapsed_ms=%d", message.count(), message.count()+1050, rows, time.Since(started).Milliseconds())
}
