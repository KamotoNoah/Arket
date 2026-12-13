// All cues share a D major pentatonic scale. Short, dry strikes for controls,
// longer glass harmonics for milestones, and a soft chord under the final bell.
const D3=146.83,A3=220,B3=246.94,D4=293.66,E4=329.63,Fs4=369.99,A4=440,B4=493.88,
  D5=587.33,E5=659.26,Fs5=739.99,A5=880,D6=1174.66;

type Voice="tap"|"glass"|"bloom";
type Note=readonly [offsetMs:number,hz:number,decayMs:number,level:number,voice?:Voice,pan?:number];
const scores={
  selection:[[0,E5,75,.031,"tap"]],
  commit:[[0,D4,135,.045,"tap"],[48,A4,135,.035,"tap"]],
  send:[[0,A4,100,.029,"tap"],[38,E5,135,.024]],
  message:[[0,Fs5,240,.034],[78,D5,320,.036]],
  success:[[0,A4,220,.038],[76,D5,310,.035]],
  reject:[[0,D4,175,.046,"tap"],[98,A3,260,.043,"tap"]],
  listed:[[0,D4,330,.044],[74,Fs4,330,.039],[147,A4,460,.036]],
  matched:[[0,D4,510,.05,"glass",-.18],[74,A4,380,.046],[154,E5,510,.04,"glass",.2],[239,Fs5,630,.036]],
  secured:[[0,A3,240,.056,"tap"],[52,A4,310,.039]],
  ready:[[0,Fs4,420,.043],[83,B4,430,.042,"glass",-.15],[175,A5,640,.034,"glass",.18]],
  reported:[[0,A5,330,.038],[122,E5,420,.038],[288,A5,590,.036]],
  releasing:[[0,A3,580,.049,"bloom"],[32,A4,300,.034],[113,B4,360,.034],[191,E5,470,.031]],
  completed:[
    [0,D3,1140,.061,"bloom"],[0,D4,610,.053],[73,Fs4,620,.047,"glass",-.22],
    [150,A4,780,.045,"glass",.22],[234,E5,570,.035],[330,D5,1080,.046],
    [332,Fs5,900,.024,"bloom",-.28],[365,D6,780,.017,"glass",.26],
  ],
  attention:[[0,B3,370,.05],[0,Fs4,260,.035],[224,E4,440,.044]],
  closed:[[0,A4,360,.037],[134,D4,540,.04]],
} as const satisfies Record<string,readonly Note[]>;
export type Sound=keyof typeof scores;

// The high partials fade first, leaving a round, quiet fundamental. Slightly
// stretched overtones give the bell a shimmer without a reverb or sample file.
const partials={
  tap:[[1,1,1],[2.7,.14,.36]],
  glass:[[1,1,1],[2.006,.23,.57],[4.13,.073,.21]],
  bloom:[[1,1,1],[1.008,.52,.91],[2,.32,.7]],
} as const;

export function scheduleSound(context:BaseAudioContext,sound:Sound,at=context.currentTime){
  const notes:readonly Note[]=scores[sound];
  for(const [offset,hz,decay,level,voice="glass",pan] of notes){
    const start=at+offset/1000;
    const attack=voice==="bloom" ? .045 : voice==="tap" ? .003 : .007;
    let output:AudioNode=context.destination;
    if(pan&&context.createStereoPanner){
      const stereo=context.createStereoPanner();
      stereo.pan.value=pan;
      stereo.connect(output);
      output=stereo;
    }
    for(const [ratio,strength,length] of partials[voice]){
      const oscillator=context.createOscillator(),envelope=context.createGain();
      const peak=level*strength,end=start+decay*length/1000;
      const frequency=hz*ratio;
      oscillator.frequency.setValueAtTime(frequency*(voice==="tap"?1.32:1.006),start);
      oscillator.frequency.exponentialRampToValueAtTime(frequency,start+.018);
      envelope.gain.setValueAtTime(0,start);
      envelope.gain.linearRampToValueAtTime(peak,start+attack);
      envelope.gain.exponentialRampToValueAtTime(peak*.001,end);
      envelope.gain.linearRampToValueAtTime(0,end+.005);
      oscillator.connect(envelope).connect(output);
      oscillator.start(start);
      oscillator.stop(end+.005);
    }
  }
}
