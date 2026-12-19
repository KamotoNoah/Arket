// Only application-owned strings may contain terminal escapes. Peer text,
// service errors and wallet labels stay on one line and cannot reorder amounts.
export const terminalText=(value:unknown)=>String(value??"").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu," ");
export const clear="\x1b[2J\x1b[H",normal="\x1b[0m",cursor="\x1b[?25h",hide="\x1b[?25l";
// Arket's app.css roles. Leave the terminal background, font and zoom alone.
const colored=process.stdout.isTTY&&process.env.NO_COLOR===undefined&&process.env.TERM!=="dumb";
const trueColor=/^(truecolor|24bit)$/i.test(process.env.COLORTERM??"");
const color=(rgb:string,index:number,plane=38)=>!colored?"":"\x1b["+plane+";"+(trueColor?"2;"+rgb:"5;"+index)+"m";
export const bold="\x1b[1m",brand=color("253;139;32",208),accent=color("168;209;255",153);
export const dim=color("177;177;187",249),positive=color("162;217;178",151),negative=color("255;179;179",217);
export const selected=colored?accent+color("32;46;64",235,48):"\x1b[7m";

export const heading=(line:string)=>colored?accent+bold+line+normal:line;

function charWidth(char:string){
  const n=char.codePointAt(0)!;
  if(n<0x300)return 1;
  if(/\p{Mark}/u.test(char))return 0;
  return (n>=0x1100&&n<=0x115f)||(n>=0x2e80&&n<=0xa4cf)||(n>=0xac00&&n<=0xd7a3)||
    (n>=0xf900&&n<=0xfaff)||(n>=0xfe10&&n<=0xfe6f)||(n>=0xff01&&n<=0xff60)||
    (n>=0xffe0&&n<=0xffe6)||n>=0x20000||/\p{Emoji_Presentation}/u.test(char)?2:1;
}
export function cells(value:string){
  let width=0;
  for(const char of value)width+=charWidth(char);
  return width;
}
export function clip(value:unknown,width:number){
  const text=terminalText(value);
  if(width<=0)return "";
  if(text.length<=width&&/^[ -~]*$/.test(text)||cells(text)<=width)return text;
  let line="",size=0;
  for(const char of text){
    size+=charWidth(char);
    if(size>=width)break;
    line+=char;
  }
  return line+"…";
}
export function wrap(value:unknown,width:number){
  const lines:string[]=[];
  let line="",size=0;
  for(const char of terminalText(value)){
    const next=charWidth(char);
    if(size+next>width&&line){lines.push(line);line="";size=0;}
    line+=char;size+=next;
  }
  lines.push(line);
  return lines;
}

// Redraw just the changed lines. Full clears are reserved for resizing
// and returning from a prompt that wrote into the alternate screen.
export function paint(frame:string[],previous?:string[]){
  let output=previous?"":hide+clear;
  frame.forEach((line,i)=>{
    if(line!==previous?.[i])output+="\x1b["+(i+1)+";1H\x1b[2K"+line;
  });
  return output;
}
