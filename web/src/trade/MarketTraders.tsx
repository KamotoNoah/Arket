import {useId} from "react";

// Separate the two traders from the welcome scene so they can lean over the button.
export function MarketTraders(){
  const id=useId();
  const scene=<image href="/assets/brand/cover.webp" width="896" height="1344"/>;
  return <>
    <svg aria-hidden="true" className="market-shop" viewBox="0 80 443 955">{scene}</svg>
    <svg aria-hidden="true" className="market-port" viewBox="468 182 429 943">{scene}</svg>
    <svg aria-hidden="true" className="market-fox" viewBox="-3 265 449 458">
      <defs>
        <clipPath id={id+"fox"}><path d="M-8 526 Q93 460 125 425 L112 443 L177 413 L165 407 L211 389 L186 388 L225 380 L215 370 L235 365 Q255 266 279 276 Q295 277 313 341 L328 343 Q362 268 360 377 Q405 431 381 458 L418 506 Q443 522 399 533 Q382 541 329 518 Q290 522 308 567 L288 550 L286 578 L279 576 L285 632 L304 629 Q312 575 360 579 Q433 558 437 629 Q449 643 419 668 L394 675 L325 683 L266 708 L224 696 L190 699 L127 703 L100 728 L0 717Z"/></clipPath>
      </defs>
      <g clipPath={"url(#"+id+"fox)"}>{scene}</g>
    </svg>
    <svg aria-hidden="true" className="market-otter" viewBox="466 460 434 462">
      <defs>
        <clipPath id={id+"otter"}><path d="M896 665 Q795 642 779 625 Q742 493 675 488 Q627 473 591 488 L572 488 Q548 513 587 551 L626 589 L623 690 Q574 683 559 653 L538 635 Q558 584 510 584 Q462 582 477 638 L485 651 Q465 680 515 696 L646 780 L657 852 Q616 853 602 882 L686 885 Q673 902 748 902 L796 899 L896 918Z"/></clipPath>
        <radialGradient id={id+"shine"}>
          <stop stopColor="#fffbd6"/><stop offset="1" stopColor="#ffd25f" stopOpacity="0"/>
        </radialGradient>
      </defs>
      <g clipPath={"url(#"+id+"otter)"}>{scene}</g>
      <circle cx="520" cy="590" r="24" fill={"url(#"+id+"shine)"}/>
    </svg>
  </>;
}
