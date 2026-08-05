import * as ethers from "ethers";
import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { motion } from "motion/react";
import { AppKit } from "@circle-fin/app-kit";
import { createViemAdapterFromProvider } from "@circle-fin/adapter-viem-v2";

// ── Singletons ───────────────────────────────────────────────────
const appKit = new AppKit();

// ── Contracts ────────────────────────────────────────────────────
const PAYMENT_ROUTER      = "0xc3ADE2D278DdcA8Afbf121bCAe965cA846f30303";
const MERCHANT_WALLET     = "0xA4cf5E5d4296C998eD66AE4673E14c8C0919832A"; // x402 demo payments settle here
const USDC_ADDRESS        = "0x3600000000000000000000000000000000000000";
const EURC_ADDRESS        = "0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a";
const IDENTITY_REGISTRY   = "0x8004A818BFB912233c491871b3d84c89A494BD9e";
const MEMO_CONTRACT       = "0x5294E9927c3306DcBaDb03fe70b92e01cCede505";
const MULTICALL3_FROM     = "0x522fAf9A91c41c443c66765030741e4AaCe147D0";
const REPUTATION_REGISTRY = "0x8004B663056A597Dffe9eCcC1965A193B7388713";
const ARC_CHAIN_ID_HEX    = "0x4cef52";
const ARC_CHAIN_ID_BIG    = 5042002n;
const ARC_RPC             = "https://rpc.testnet.arc.network";

const ROUTER_ABI = [
  "function registerMerchant(string calldata name, address preferredToken) external returns (bytes32)",
  "function createInvoice(bytes32 merchantId, address token, uint256 amount, uint256 ttlSeconds) external returns (uint256)",
  "function payInvoice(uint256 invoiceId, bytes32 memoHash) external",
  "function pay(bytes32 merchantId, address token, uint256 amount, bytes32 memoHash) external",
  "function getInvoice(uint256 invoiceId) external view returns (tuple(bytes32 merchantId, address token, uint256 amount, uint256 expiresAt, bool paid))",
  "function nextInvoiceId() external view returns (uint256)",
  "event MerchantRegistered(bytes32 indexed merchantId, address indexed addr, string name, address preferredToken)",
  "event PaymentSettled(uint256 indexed invoiceId, address indexed payer, bytes32 indexed merchantId, address token, uint256 netAmount, uint256 fee, bytes32 memoHash)",
  "event DirectPayment(address indexed payer, bytes32 indexed merchantId, address token, uint256 netAmount, uint256 fee, bytes32 memoHash)",
];

const ERC20_ABI = [
  "function approve(address spender, uint256 amount) external returns (bool)",
  "function allowance(address owner, address spender) external view returns (uint256)",
  "function balanceOf(address account) external view returns (uint256)",
  "function transfer(address to, uint256 amount) external returns (bool)",
];

const MEMO_ABI = [
  "function execute(address target, bytes calldata data, bytes calldata memo) external payable returns (bytes memory)",
  "event Memo(uint256 indexed index, address indexed sender, bytes memo)",
];

const IDENTITY_ABI = [
  "function register(string calldata metadataURI) external returns (uint256)",
  "function tokenOfOwnerByIndex(address owner, uint256 index) external view returns (uint256)",
  "function tokenURI(uint256 tokenId) external view returns (string)",
  "function balanceOf(address owner) external view returns (uint256)",
];

// ── Helpers ───────────────────────────────────────────────────────
const fmt     = (a) => a ? `${a.slice(0,6)}…${a.slice(-4)}` : "";
const fmtAmt  = (n) => Number(n).toLocaleString("en-US", { maximumFractionDigits:4 });
const calcMid = (addr, name) =>
  ethers.keccak256(ethers.solidityPacked(["address","string"], [addr, name]));
const readProvider = () => new ethers.JsonRpcProvider(ARC_RPC);

// Query events in small backward chunks to avoid RPC 413 (payload too large) on wide ranges.
// Returns all matching events found within the scanned window, oldest-first.
const queryEventsPaginated = async (contract, filter, { chunk = 5000, maxChunks = 100 } = {}) => {
  let latest = null;
  try { latest = await contract.runner.provider.getBlockNumber(); } catch {}
  if (latest === null) return [];
  const all = [];
  let to = latest;
  for (let i = 0; i < maxChunks && to >= 0; i++) {
    const from = Math.max(0, to - chunk + 1);
    try {
      const events = await contract.queryFilter(filter, from, to);
      if (events.length) all.push(...events);
    } catch { /* chunk rejected/errored — keep scanning further back */ }
    to = from - 1;
  }
  return all.reverse(); // newest-first, matching prior .reverse() usage at call sites
};

// ── Design ───────────────────────────────────────────────────────
const C = {
  bg:"#F5F4F0", panel:"#FFFFFF", navy:"#0A0E1B", navyMid:"#141B32",
  violet:"#2F6FED", violetLt:"#E8F0FE", violetDim:"#2F6FED18",
  violet2:"#1FB574", gradient:"linear-gradient(135deg,#2F6FED 0%,#1FB574 100%)",
  pink:"#EC4899", amber:"#D97706", green:"#059669", red:"#DC2626",
  text:"#0A0E1B", sub:"#4B5563", muted:"#9CA3AF", border:"#E5E7EB",
  mono:"'JetBrains Mono','SF Mono','Fira Code',monospace",
};

// ── UI Atoms ──────────────────────────────────────────────────────
function Alert({ status }) {
  if (!status) return null;
  const color = status.err ? C.red : status.ok ? C.green : C.violet;
  const bg    = status.err ? "#FEF2F2" : status.ok ? "#ECFDF5" : "#F5F3FF";
  return (
    <div style={{ padding:"10px 14px", borderRadius:10, marginBottom:14, fontSize:13,
      background:bg, color, border:`1px solid ${color}33`, fontWeight:500, wordBreak:"break-all" }}>
      {status.err?"⚠ ":status.ok?"✓ ":"⟳ "}{status.err||status.ok||status.info}
    </div>
  );
}

function Btn({ children, onClick, variant="primary", disabled, small, style={} }) {
  const [enter, setEnter] = useState(null);
  const v = {
    primary:{ background:C.gradient, color:"#fff", border:"none", boxShadow:"0 2px 8px rgba(47,111,237,0.28)" },
    ghost:  { background:"transparent", color:enter?"#fff":C.violet, border:`1.5px solid ${C.violet}` },
    soft:   { background:C.violetLt, color:C.violet, border:"none" },
    danger: { background:"#FEF2F2", color:C.red, border:`1px solid ${C.red}33` },
    outline:{ background:"transparent", color:C.sub, border:`1.5px solid ${C.border}` },
  };
  const fillable = variant==="ghost";
  const onEnter = (e) => {
    if (!fillable) return;
    const r = e.currentTarget.getBoundingClientRect();
    setEnter({ x:e.clientX-r.left, y:e.clientY-r.top });
  };
  return (
    <button onClick={disabled?undefined:onClick}
      onMouseEnter={onEnter} onMouseLeave={()=>setEnter(null)} style={{
      display:"inline-flex", alignItems:"center", justifyContent:"center", gap:6,
      borderRadius:11, cursor:disabled?"not-allowed":"pointer", position:"relative", overflow:"hidden",
      fontWeight:600, fontSize:small?12:14, padding:small?"7px 14px":"12px 22px",
      opacity:disabled?0.4:1, fontFamily:"inherit", letterSpacing:"-0.01em", transition:"color 0.2s ease",
      ...v[variant], ...style
    }}>
      {variant==="primary" && !disabled && <span className="shimmer-sweep"/>}
      {fillable && enter && <span style={{ position:"absolute", left:enter.x, top:enter.y,
        width:12, height:12, marginLeft:-6, marginTop:-6, borderRadius:99, background:C.gradient,
        transform:"scale(24)", transition:"transform 0.4s ease", zIndex:0 }}/>}
      <span style={{ position:"relative", zIndex:1 }}>{children}</span>
    </button>
  );
}

function Field({ label, value, onChange, placeholder, mono, hint, readOnly }) {
  const [focus, setFocus] = useState(false);
  return (
    <div style={{ marginBottom:14 }}>
      {label && <label style={{ display:"block", fontSize:11, fontWeight:600, color:C.sub,
        textTransform:"uppercase", letterSpacing:"0.8px", marginBottom:5 }}>{label}</label>}
      <input value={value} onChange={e=>onChange&&onChange(e.target.value)}
        placeholder={placeholder} readOnly={readOnly}
        onFocus={()=>setFocus(true)} onBlur={()=>setFocus(false)}
        style={{ width:"100%", padding:"10px 13px", borderRadius:10, fontSize:13,
          fontFamily:mono?"'SF Mono','Fira Code',monospace":"inherit",
          color:C.text, background:readOnly?"#F3F4F6":focus?"#FAFBFF":C.bg,
          border:`1.5px solid ${focus&&!readOnly?C.violet:C.border}`,
          outline:"none", boxSizing:"border-box" }} />
      {hint && <div style={{ fontSize:11, color:C.muted, marginTop:4 }}>{hint}</div>}
    </div>
  );
}

function TokenPills({ value, onChange }) {
  return (
    <div style={{ display:"flex", gap:8, marginBottom:16 }}>
      {["USDC","EURC"].map(t=>(
        <button key={t} onClick={()=>onChange(t)} style={{
          flex:1, padding:"9px 0", borderRadius:8,
          border:`1.5px solid ${value===t?C.violet:C.border}`,
          background:value===t?C.violetDim:"transparent",
          color:value===t?C.violet:C.sub,
          fontWeight:600, fontSize:13, cursor:"pointer", fontFamily:"inherit",
        }}>{t==="USDC"?"🇺🇸":"🇪🇺"} {t}</button>
      ))}
    </div>
  );
}

function Section({ title, right, children }) {
  const ref = useRef(null);
  const [spot, setSpot] = useState({ x:50, y:0, on:false });
  const onMove = (e) => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    setSpot({ x:((e.clientX-r.left)/r.width)*100, y:((e.clientY-r.top)/r.height)*100, on:true });
  };
  return (
    <div ref={ref} className="arc-card" onMouseMove={onMove} onMouseLeave={()=>setSpot(s=>({...s,on:false}))}
      style={{ position:"relative", background:"rgba(255,255,255,0.80)", backdropFilter:"blur(16px)",
      WebkitBackdropFilter:"blur(16px)", borderRadius:18, border:"1px solid rgba(255,255,255,0.5)",
      overflow:"hidden", boxShadow:"0 4px 24px rgba(5,8,17,0.18)", marginBottom:14 }}>
      <div style={{ position:"absolute", inset:0, pointerEvents:"none", opacity:spot.on?1:0,
        transition:"opacity 0.3s ease",
        background:`radial-gradient(280px circle at ${spot.x}% ${spot.y}%, rgba(47,111,237,0.06), transparent 70%)` }}/>
      <div style={{ position:"relative", padding:"14px 20px", borderBottom:`1px solid ${C.border}`,
        display:"flex", alignItems:"center", justifyContent:"space-between" }}>
        <span style={{ fontSize:14, fontWeight:700, color:C.text, letterSpacing:"-0.01em",
          display:"flex", alignItems:"center", gap:8 }}>
          <span style={{ width:6, height:6, borderRadius:99, background:C.gradient, flexShrink:0 }}/>
          {title}
        </span>
        {right}
      </div>
      <div style={{ position:"relative", padding:"18px 20px" }}>{children}</div>
    </div>
  );
}

function Badge({ children, color=C.violet }) {
  return (
    <span style={{ background:color+"18", color, border:`1px solid ${color}33`,
      borderRadius:20, padding:"2px 10px", fontSize:11, fontWeight:700 }}>
      {children}
    </span>
  );
}

function AnimatedGradientBG() {
  const [pos, setPos] = useState({ x:50, y:40 });
  useEffect(() => {
    const onMove = (e) => setPos({ x:(e.clientX/window.innerWidth)*100, y:(e.clientY/window.innerHeight)*100 });
    window.addEventListener("mousemove", onMove);
    return () => window.removeEventListener("mousemove", onMove);
  }, []);
  return (
    <div style={{ position:"fixed", inset:0, zIndex:0, overflow:"hidden",
      background:"linear-gradient(135deg, rgb(9,13,26), rgb(5,8,17))" }}>
      <div className="gradient-blob blob-a"/>
      <div className="gradient-blob blob-b"/>
      <div className="gradient-blob blob-c"/>
      <div style={{ position:"absolute", width:"45%", height:"45%",
        left:`${pos.x}%`, top:`${pos.y}%`, transform:"translate(-50%,-50%)", borderRadius:"50%",
        background:"radial-gradient(circle at center, rgba(47,111,237,0.45), transparent 65%)",
        mixBlendMode:"hard-light", filter:"blur(50px)", transition:"left 0.5s ease-out, top 0.5s ease-out",
        pointerEvents:"none" }}/>
    </div>
  );
}

function seeded(index, salt) {
  const v = Math.sin(index*91.73 + salt*37.11) * 10000;
  return v - Math.floor(v);
}

function ArcPayHero({ onGetStarted, ctaLabel="Get started →" }) {
  const rootRef = useRef(null);
  const [glow, setGlow] = useState({ x:50, y:30 });

  const staticStars = useMemo(() => Array.from({ length:36 }, (_,i) => ({
    x: seeded(i,1)*100, y: seeded(i,2)*100, size: 1+seeded(i,3)*2.2,
    opacity: 0.25+seeded(i,4)*0.5, delay: seeded(i,5)*4, duration: 2.4+seeded(i,6)*3.2,
  })), []);

  const shootingStars = useMemo(() => {
    const hLines = [2,4,6,9], vLines = [3,6,9];
    return Array.from({ length:5 }, (_,i) => {
      const axis = i%3===1 ? "vertical" : "horizontal";
      const dir = i%2===0 ? 1 : -1;
      const lanes = axis==="horizontal" ? hLines : vLines;
      return {
        axis, line: lanes[i%lanes.length],
        start: dir===1 ? "-18%" : "112%", end: dir===1 ? "112%" : "-18%",
        length: 70+seeded(i,15)*90, delay: seeded(i,16)*6+i*0.6,
        duration: 1.6+seeded(i,17)*1.4, repeatDelay: 4+seeded(i,18)*5, dir,
      };
    });
  }, []);

  const onMove = (e) => {
    const r = rootRef.current?.getBoundingClientRect();
    if (!r) return;
    setGlow({ x:((e.clientX-r.left)/r.width)*100, y:((e.clientY-r.top)/r.height)*100 });
  };

  return (
    <div ref={rootRef} onMouseMove={onMove} style={{ position:"relative", minHeight:280, width:"100%",
      overflow:"hidden", borderRadius:22, marginBottom:20, border:"1px solid rgba(255,255,255,0.08)",
      background:"linear-gradient(180deg,#07090f 0%,#0b1020 55%,#07090f 100%)" }}>
      {/* grid */}
      <div style={{ position:"absolute", inset:0, opacity:0.6, pointerEvents:"none",
        backgroundImage:"linear-gradient(to right, rgba(255,255,255,0.06) 1px, transparent 1px), linear-gradient(to bottom, rgba(255,255,255,0.06) 1px, transparent 1px)",
        backgroundSize:"40px 40px" }}/>
      {/* vignette */}
      <div style={{ position:"absolute", inset:0, pointerEvents:"none",
        background:"radial-gradient(circle at center, transparent 0%, rgba(7,9,15,0.2) 55%, rgba(7,9,15,0.95) 100%)" }}/>
      {/* mouse glow */}
      <div style={{ position:"absolute", inset:0, pointerEvents:"none", transition:"background 0.2s ease",
        background:`radial-gradient(circle at ${glow.x}% ${glow.y}%, rgba(47,111,237,0.28), transparent 34%), radial-gradient(circle at 72% 72%, rgba(31,181,116,0.18), transparent 30%)` }}/>
      {/* static stars */}
      {staticStars.map((s,i)=>(
        <motion.span key={i} style={{ position:"absolute", left:`${s.x}%`, top:`${s.y}%`,
          width:s.size, height:s.size, borderRadius:99, background:"#fff", opacity:s.opacity,
          boxShadow:"0 0 8px rgba(255,255,255,0.5)", pointerEvents:"none" }}
          animate={{ opacity:[s.opacity*0.5, s.opacity, s.opacity*0.5], scale:[0.85,1.15,0.85] }}
          transition={{ duration:s.duration, delay:s.delay, repeat:Infinity, ease:"easeInOut" }}/>
      ))}
      {/* shooting stars */}
      {shootingStars.map((r,i)=>{
        const horiz = r.axis==="horizontal";
        const linePos = `${r.line*40}px`;
        const grad = horiz ? (r.dir===1?"90deg":"270deg") : (r.dir===1?"180deg":"0deg");
        return (
          <motion.span key={i} style={{ position:"absolute",
            left: horiz ? r.start : linePos, top: horiz ? linePos : r.start,
            width: horiz ? r.length : 1, height: horiz ? 1 : r.length, borderRadius:99, pointerEvents:"none",
            background:`linear-gradient(${grad}, transparent 0%, rgba(31,181,116,0.5) 30%, rgba(255,255,255,0.95) 55%, transparent 100%)`,
            boxShadow:"0 0 12px rgba(47,111,237,0.5)" }}
            initial={{ opacity:0 }}
            animate={{ left: horiz ? [r.start, r.end] : linePos, top: horiz ? linePos : [r.start, r.end], opacity:[0,1,1,0] }}
            transition={{ duration:r.duration, delay:r.delay, repeat:Infinity, repeatDelay:r.repeatDelay, ease:"easeOut" }}/>
        );
      })}
      {/* content */}
      <motion.div style={{ position:"relative", zIndex:1, display:"flex", flexDirection:"column",
        alignItems:"center", justifyContent:"center", textAlign:"center", padding:"48px 20px", minHeight:280 }}
        initial={{ opacity:0, y:16 }} animate={{ opacity:1, y:0 }} transition={{ duration:0.6 }}>
        <div style={{ display:"inline-flex", alignItems:"center", gap:6, borderRadius:99,
          border:"1px solid rgba(47,111,237,0.3)", background:"rgba(47,111,237,0.12)",
          padding:"5px 12px", fontSize:11, fontWeight:600, color:"#8FB4FF", marginBottom:16 }}>
          ✨ Powered by Arc
        </div>
        <div style={{ fontSize:32, fontWeight:800, color:"#fff", letterSpacing:"-0.03em", lineHeight:1.15 }}>
          Payments that feel instant
        </div>
        <div style={{ marginTop:12, maxWidth:440, fontSize:14, color:"rgba(255,255,255,0.65)", lineHeight:1.6 }}>
          ArcPay routes stablecoin payments through Arc — sub-second settlement, USDC-native gas, always wallet-controlled.
        </div>
        <div style={{ marginTop:24, display:"flex", gap:10, flexWrap:"wrap", justifyContent:"center" }}>
          <button onClick={onGetStarted} style={{ display:"inline-flex", alignItems:"center", gap:8,
            borderRadius:99, background:"#fff", color:"#0A0E1B", border:"none",
            padding:"10px 20px", fontSize:13, fontWeight:700, cursor:"pointer", fontFamily:"inherit" }}>
            {ctaLabel}
          </button>
          <a href="https://testnet.arcscan.app" target="_blank" rel="noopener noreferrer"
            style={{ display:"inline-flex", alignItems:"center", borderRadius:99,
            border:"1px solid rgba(255,255,255,0.2)", background:"rgba(255,255,255,0.06)", color:"#fff",
            padding:"10px 20px", fontSize:13, fontWeight:700, textDecoration:"none" }}>
            View Explorer
          </a>
        </div>
      </motion.div>
    </div>
  );
}

function TxRow({ tx }) {
  return (
    <div className="arc-card" style={{ display:"flex", alignItems:"center", justifyContent:"space-between",
      padding:"13px 14px", borderRadius:14, border:`1px solid ${C.border}`,
      background:"linear-gradient(180deg,#ffffff 0%,#fbfbfa 100%)", marginBottom:8 }}>
      <div style={{ display:"flex", alignItems:"center", gap:11 }}>
        <div style={{ width:36, height:36, borderRadius:99, background:C.gradient,
          display:"flex", alignItems:"center", justifyContent:"center", fontSize:15, color:"#fff",
          fontWeight:700, boxShadow:"0 1px 3px rgba(47,111,237,0.25)" }}>↙</div>
        <div>
          <div style={{ fontSize:13, fontWeight:700, color:C.text }}>{tx.ref||"Payment"}</div>
          <div style={{ fontSize:11, color:C.muted, fontFamily:C.mono }}>{fmt(tx.from)}</div>
        </div>
      </div>
      <div style={{ textAlign:"right" }}>
        <div className="stat-num" style={{ fontSize:14, fontWeight:700, color:C.green, fontFamily:C.mono }}>+{fmtAmt(tx.amount)}</div>
        <div style={{ fontSize:10, color:C.muted, fontWeight:600 }}>USDC</div>
      </div>
    </div>
  );
}

function createBeam(width, height) {
  const angle = -35 + Math.random()*10;
  return {
    x: Math.random()*width*1.5 - width*0.25,
    y: Math.random()*height*1.5 - height*0.25,
    width: 14 + Math.random()*24,
    length: height*2.5,
    angle,
    speed: 0.4 + Math.random()*0.7,
    opacity: 0.14 + Math.random()*0.16,
    hue: 152 + Math.random()*65, // brand green(152) → blue(217) range
    pulse: Math.random()*Math.PI*2,
    pulseSpeed: 0.02 + Math.random()*0.03,
  };
}

function BeamsBackground() {
  const canvasRef = useRef(null);
  const beamsRef = useRef([]);
  const rafRef = useRef(0);
  const MIN_BEAMS = 10;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      const parent = canvas.parentElement;
      const w = parent.offsetWidth, h = parent.offsetHeight;
      canvas.width = w * dpr; canvas.height = h * dpr;
      canvas.style.width = w + "px"; canvas.style.height = h + "px";
      ctx.setTransform(1,0,0,1,0,0);
      ctx.scale(dpr, dpr);
      beamsRef.current = Array.from({ length: MIN_BEAMS }, () => createBeam(canvas.width, canvas.height));
    };
    resize();
    window.addEventListener("resize", resize);

    function resetBeam(beam, index, total) {
      const parent = canvas.parentElement;
      const w = parent.offsetWidth, h = parent.offsetHeight;
      const column = index % 3;
      const spacing = w / 3;
      beam.y = h + 60;
      beam.x = column*spacing + spacing/2 + (Math.random()-0.5)*spacing*0.5;
      beam.width = 40 + Math.random()*40;
      beam.speed = 0.35 + Math.random()*0.3;
      beam.hue = 152 + (index*65)/total;
      beam.opacity = 0.18 + Math.random()*0.1;
      return beam;
    }

    function drawBeam(ctx, beam) {
      ctx.save();
      ctx.translate(beam.x, beam.y);
      ctx.rotate(beam.angle*Math.PI/180);
      const pulsing = beam.opacity * (0.8+Math.sin(beam.pulse)*0.2);
      const gradient = ctx.createLinearGradient(0,0,0,beam.length);
      gradient.addColorStop(0,   `hsla(${beam.hue},85%,65%,0)`);
      gradient.addColorStop(0.1, `hsla(${beam.hue},85%,65%,${pulsing*0.5})`);
      gradient.addColorStop(0.4, `hsla(${beam.hue},85%,65%,${pulsing})`);
      gradient.addColorStop(0.6, `hsla(${beam.hue},85%,65%,${pulsing})`);
      gradient.addColorStop(0.9, `hsla(${beam.hue},85%,65%,${pulsing*0.5})`);
      gradient.addColorStop(1,   `hsla(${beam.hue},85%,65%,0)`);
      ctx.fillStyle = gradient;
      ctx.fillRect(-beam.width/2, 0, beam.width, beam.length);
      ctx.restore();
    }

    function animate() {
      ctx.clearRect(0,0,canvas.width,canvas.height);
      ctx.filter = "blur(18px)";
      const total = beamsRef.current.length;
      beamsRef.current.forEach((beam,i)=>{
        beam.y -= beam.speed;
        beam.pulse += beam.pulseSpeed;
        if (beam.y + beam.length < -60) resetBeam(beam, i, total);
        drawBeam(ctx, beam);
      });
      rafRef.current = requestAnimationFrame(animate);
    }
    animate();
    return () => { cancelAnimationFrame(rafRef.current); window.removeEventListener("resize", resize); };
  }, []);

  return (
    <>
      <canvas ref={canvasRef} style={{ position:"absolute", inset:0, filter:"blur(6px)" }}/>
      <motion.div style={{ position:"absolute", inset:0, background:"rgba(10,14,27,0.06)" }}
        animate={{ opacity:[0.05,0.15,0.05] }}
        transition={{ duration:10, ease:"easeInOut", repeat:Infinity }}/>
    </>
  );
}

function QRDisplay({ value, size=160 }) {
  const url = `https://api.qrserver.com/v1/create-qr-code/?size=${size}x${size}&data=${encodeURIComponent(value)}&bgcolor=ffffff&color=0f1629&margin=2`;
  return (
    <div style={{ display:"flex", flexDirection:"column", alignItems:"center", gap:8 }}>
      <img src={url} alt="QR Code" width={size} height={size}
        style={{ borderRadius:8, border:`1px solid ${C.border}` }}/>
    </div>
  );
}

// ── About Tab ─────────────────────────────────────────────────────
const FEATURES = [
  { icon:"🏪", title:"Merchant Registration", desc:"Register your store on-chain with a settlement token — every store gets a unique on-chain merchantId." },
  { icon:"💳", title:"Direct Payments", desc:"Payers send USDC/EURC straight to a merchant via the Payment Router, with an optional memo." },
  { icon:"📄", title:"Invoices + QR", desc:"Generate a time-limited invoice and share it as a scannable QR code for easy checkout." },
  { icon:"🌉", title:"Cross-chain Bridge", desc:"Bring native USDC from Ethereum, Base, or Arbitrum Sepolia to Arc via Circle's CCTP v2." },
  { icon:"🔌", title:"x402 Pay-per-use APIs", desc:"Agents pay for API calls with signed EIP-3009 authorizations — no API key required." },
  { icon:"🤖", title:"Agent Identity", desc:"Register an on-chain AI agent identity under the ERC-8004 standard and build reputation." },
];

const HOW_TO_STEPS = [
  { n:"1", title:"Connect your wallet", desc:"Click Connect wallet — ArcPay auto-switches MetaMask to Arc Testnet." },
  { n:"2", title:"Register your store", desc:"Go to Merchant → enter a store name and pick your settlement token (USDC or EURC)." },
  { n:"3", title:"Share your address", desc:"Give payers your wallet address, or generate an invoice + QR code for a specific amount." },
  { n:"4", title:"Get paid instantly", desc:"Payments settle on Arc in under a second — view them live under Received payments." },
];

const TRUST_PILLARS = [
  { icon:"🔒", title:"Non-custodial", desc:"ArcPay never holds your funds. Every payment moves wallet-to-wallet through the Router contract." },
  { icon:"👁️", title:"Every action visible", desc:"See the exact amount, token, and merchant before you ever sign a transaction." },
  { icon:"✋", title:"Explicit consent", desc:"Nothing executes without your wallet's approval — no hidden allowances, no surprises." },
];

function AboutTab({ onGetStarted, connected }) {
  return (
    <div>
      <ArcPayHero onGetStarted={onGetStarted} ctaLabel={connected ? "Get started →" : "Connect wallet →"}/>

      <Section title="What ArcPay does">
        <div className="feature-grid-3col" style={{ display:"grid", gridTemplateColumns:"repeat(3,1fr)", gap:12 }}>
          {FEATURES.map(f=>(
            <div key={f.title} className="arc-card corner-bracket" style={{ position:"relative",
              background:"rgba(255,255,255,0.78)", backdropFilter:"blur(12px)", WebkitBackdropFilter:"blur(12px)", border:"1px solid rgba(255,255,255,0.5)", borderRadius:14, padding:16 }}>
              <div style={{ width:36, height:36, borderRadius:10, background:C.violetDim,
                display:"flex", alignItems:"center", justifyContent:"center", fontSize:18, marginBottom:10 }}>{f.icon}</div>
              <div style={{ fontSize:14, fontWeight:700, color:C.text, marginBottom:4 }}>{f.title}</div>
              <div style={{ fontSize:12, color:C.sub, lineHeight:1.5 }}>{f.desc}</div>
            </div>
          ))}
        </div>
      </Section>

      <Section title="A clear path through ArcPay">
        <div style={{ display:"grid", gridTemplateColumns:"repeat(2,1fr)", gap:14 }}>
          {HOW_TO_STEPS.map(s=>(
            <div key={s.n} className="arc-card corner-bracket" style={{ position:"relative",
              background:"rgba(255,255,255,0.78)", backdropFilter:"blur(12px)", WebkitBackdropFilter:"blur(12px)",
              border:"1px solid rgba(255,255,255,0.5)", borderRadius:14, padding:16 }}>
              <div style={{ fontSize:22, fontWeight:800, color:C.violetLt,
                WebkitTextStroke:`1px ${C.violet}`, marginBottom:6 }}>{s.n.padStart(2,"0")}</div>
              <div style={{ fontSize:14, fontWeight:700, color:C.text, marginBottom:4 }}>{s.title}</div>
              <div style={{ fontSize:12, color:C.sub, lineHeight:1.55 }}>{s.desc}</div>
            </div>
          ))}
        </div>
      </Section>

      <Section title="You stay in control">
        <div style={{ display:"grid", gridTemplateColumns:"repeat(3,1fr)", gap:14 }}>
          {TRUST_PILLARS.map(p=>(
            <div key={p.title} className="arc-card corner-bracket" style={{ position:"relative",
              background:"rgba(255,255,255,0.78)", backdropFilter:"blur(12px)", WebkitBackdropFilter:"blur(12px)", border:"1px solid rgba(255,255,255,0.5)", borderRadius:14, padding:16 }}>
              <div style={{ width:36, height:36, borderRadius:10, background:C.violetDim,
                display:"flex", alignItems:"center", justifyContent:"center", fontSize:16, marginBottom:10 }}>{p.icon}</div>
              <div style={{ fontSize:13, fontWeight:700, color:C.text, marginBottom:5 }}>{p.title}</div>
              <div style={{ fontSize:12, color:C.sub, lineHeight:1.55 }}>{p.desc}</div>
            </div>
          ))}
        </div>
        <div style={{ marginTop:18, paddingTop:16, borderTop:`1px solid ${C.border}`,
          fontSize:13, fontStyle:"italic", color:C.sub, lineHeight:1.6 }}>
          "Payments shouldn't need a bank account, a merchant processor, or a browser extension you don't trust — just a wallet and a router."
        </div>
      </Section>

      <Section title="Deployed on Arc Testnet" right={<Badge color={C.violet}>Chain 5042002</Badge>}>
        <div style={{ fontSize:12, color:C.sub, lineHeight:1.7 }}>
          Gas paid natively in USDC · Router contract: <span style={{ fontFamily:C.mono, color:C.text }}>{fmt(PAYMENT_ROUTER)}</span><br/>
          RPC: rpc.testnet.arc.network · Explorer: testnet.arcscan.app
        </div>
      </Section>
    </div>
  );
}

// ── Merchant Tab ──────────────────────────────────────────────────
function MerchantTab({ wallet, provider, onStatsChange }) {
  const [storeName,     setStoreName]     = useState("");
  const [token,         setToken]         = useState("USDC");
  const [status,        setStatus]        = useState(null);
  const [myMid,         setMyMid]         = useState(null);
  const [txs,           setTxs]           = useState([]);
  const [loadingTx,     setLoadingTx]     = useState(false);
  const [invoiceAmount, setInvoiceAmount] = useState("");
  const [lastInvoiceId, setLastInvoiceId] = useState(null);
  const [showQR,        setShowQR]        = useState(false);

  const register = async () => {
    if (!provider||!storeName) return setStatus({ err:"Enter a store name" });
    try {
      setStatus({ info:"Sending transaction…" });
      const signer    = await provider.getSigner();
      const tokenAddr = token==="USDC"?USDC_ADDRESS:EURC_ADDRESS;
      const contract  = new ethers.Contract(PAYMENT_ROUTER, ROUTER_ABI, signer);
      const tx        = await contract.registerMerchant(storeName, tokenAddr);
      setStatus({ info:"Confirming on Arc…" });
      await tx.wait();
      const mid = calcMid(wallet, storeName);
      setMyMid(mid);
      setStatus({ ok:`Store registered! TX: ${fmt(tx.hash)}` });
      onStatsChange?.();
    } catch(e) { setStatus({ err:e.reason||e.shortMessage||e.message?.slice(0,120) }); }
  };

  const createInvoice = async () => {
    if (!provider||!myMid||!invoiceAmount) return setStatus({ err:"Register store first + enter amount" });
    try {
      setStatus({ info:"Creating invoice…" });
      const signer    = await provider.getSigner();
      const tokenAddr = token==="USDC"?USDC_ADDRESS:EURC_ADDRESS;
      const contract  = new ethers.Contract(PAYMENT_ROUTER, ROUTER_ABI, signer);
      const tx        = await contract.createInvoice(myMid, tokenAddr, ethers.parseUnits(invoiceAmount,6), 3600);
      await tx.wait();
      const ro   = readProvider();
      const c2   = new ethers.Contract(PAYMENT_ROUTER, ROUTER_ABI, ro);
      const next = await c2.nextInvoiceId();
      const id   = Number(next) - 1;
      setLastInvoiceId(id);
      setShowQR(true);
      setStatus({ ok:`Invoice #${id} created! Expires in 1h.` });
      onStatsChange?.();
    } catch(e) { setStatus({ err:e.reason||e.shortMessage||e.message?.slice(0,120) }); }
  };

  const loadOnchain = async () => {
    setLoadingTx(true);
    try {
      const ro       = readProvider();
      const contract = new ethers.Contract(PAYMENT_ROUTER, ROUTER_ABI, ro);
      const direct   = await queryEventsPaginated(contract, contract.filters.DirectPayment());
      const settled  = await queryEventsPaginated(contract, contract.filters.PaymentSettled());
      const all = [...direct,...settled]
        .filter(e=>!myMid||e.args.merchantId===myMid)
        .map(e=>({ from:e.args.payer, amount:Number(ethers.formatUnits(e.args.netAmount,6)).toFixed(2), ref:e.transactionHash?.slice(0,16) }));
      setTxs(all);
      if (all.length===0) setStatus({ info:"No payments found yet" });
    } catch(e) { setStatus({ err:"Load failed: "+e.message?.slice(0,60) }); }
    setLoadingTx(false);
  };

  const qrValue = lastInvoiceId !== null
    ? `arcpay:invoice:${lastInvoiceId}@${PAYMENT_ROUTER}`
    : myMid ? `arcpay:merchant:${myMid}` : "";

  return (
    <div>
      <Section title="Register your store">
        <Field label="Store name" value={storeName} onChange={setStoreName} placeholder="My Coffee Shop"
          hint={storeName?`merchantId = keccak256(address + "${storeName}")`:""}/>
        <div style={{ fontSize:11, fontWeight:600, color:C.sub, textTransform:"uppercase", letterSpacing:"0.8px", marginBottom:7 }}>Settlement token</div>
        <TokenPills value={token} onChange={setToken}/>
        {myMid && <div style={{ background:C.violetDim, borderRadius:8, padding:"8px 12px", marginBottom:12, fontSize:11, color:C.violet, fontFamily:"monospace", wordBreak:"break-all" }}>merchantId: {myMid}</div>}
        <Alert status={status}/>
        <Btn onClick={register} disabled={!wallet} style={{ width:"100%" }}>Register on Arc</Btn>
      </Section>

      {myMid && (
        <Section title="Create invoice" right={
          <button onClick={()=>setShowQR(v=>!v)} style={{ fontSize:12, color:C.violet, background:"none", border:"none", cursor:"pointer", fontWeight:600 }}>
            {showQR?"Hide QR":"Show QR"}
          </button>
        }>
          <Field label="Amount (USDC)" value={invoiceAmount} onChange={setInvoiceAmount} placeholder="10.00" hint="Invoice expires in 1 hour"/>
          <Btn onClick={createInvoice} disabled={!wallet} variant="ghost" style={{ width:"100%", marginBottom:showQR&&lastInvoiceId!==null?16:0 }}>
            Create invoice
          </Btn>
          {showQR && lastInvoiceId !== null && (
            <div style={{ display:"flex", flexDirection:"column", alignItems:"center", paddingTop:16, borderTop:`1px solid ${C.border}` }}>
              <div style={{ fontSize:12, fontWeight:600, color:C.sub, marginBottom:12 }}>Invoice #{lastInvoiceId} — scan to pay</div>
              <QRDisplay value={qrValue} size={180}/>
              <div style={{ marginTop:12, display:"flex", gap:8 }}>
                <button onClick={()=>navigator.clipboard.writeText(String(lastInvoiceId))} style={{
                  fontSize:12, color:C.violet, background:C.violetDim, border:`1px solid ${C.violet}33`,
                  borderRadius:8, padding:"6px 12px", cursor:"pointer", fontWeight:600 }}>
                  📋 Copy ID
                </button>
                <button onClick={()=>navigator.clipboard.writeText(qrValue)} style={{
                  fontSize:12, color:C.sub, background:C.bg, border:`1px solid ${C.border}`,
                  borderRadius:8, padding:"6px 12px", cursor:"pointer", fontWeight:600 }}>
                  🔗 Copy link
                </button>
              </div>
            </div>
          )}
        </Section>
      )}

      <Section title="Received payments" right={
        <Btn variant="soft" small onClick={loadOnchain} disabled={loadingTx}>
          {loadingTx?"Loading…":"⛓ Load on-chain"}
        </Btn>
      }>
        {txs.length===0
          ? <div style={{ textAlign:"center", padding:"28px 0", color:C.muted, fontSize:13 }}>No payments yet</div>
          : txs.map((tx,i)=><TxRow key={i} tx={tx}/>)
        }
      </Section>
    </div>
  );
}

// ── Payer Tab ─────────────────────────────────────────────────────
function PayerTab({ wallet, provider, onStatsChange }) {
  const [mode,         setMode]        = useState("direct");
  const [merchantAddr, setMerchantAddr]= useState("");
  const [mName,        setMName]       = useState("");
  const [amount,       setAmount]      = useState("");
  const [invoiceId,    setInvoiceId]   = useState("");
  const [memo,         setMemo]        = useState("");
  const [token,        setToken]       = useState("USDC");
  const [status,       setStatus]      = useState(null);
  const [invoiceInfo,  setInvoiceInfo] = useState(null);
  const [lookupStatus, setLookupStatus]= useState("idle"); // idle | loading | found | notfound
  const [resolvedMid,  setResolvedMid] = useState(null);

  // Auto-lookup merchant by address via Arcscan's (Blockscout) indexed logs API —
  // far more reliable than scanning eth_getLogs directly against the RPC node,
  // which rejects wide block ranges with 413 / rate-limits repeated small-range calls.
  useEffect(() => {
    let cancelled = false;
    if (!ethers.isAddress(merchantAddr)) {
      setLookupStatus("idle"); setResolvedMid(null); setMName("");
      return;
    }
    setLookupStatus("loading");
    (async () => {
      try {
        const topic0 = ethers.id("MerchantRegistered(bytes32,address,string,address)");
        const topic2 = "0x" + "0".repeat(24) + merchantAddr.slice(2).toLowerCase(); // addr is the 2nd indexed param → topics[2]
        const url = `https://testnet.arcscan.app/api?module=logs&action=getLogs&fromBlock=0&toBlock=latest`
          + `&address=${PAYMENT_ROUTER}&topic0=${topic0}&topic2=${topic2}&topic0_2_opr=and`;
        const res = await fetch(url);
        const data = await res.json();
        if (cancelled) return;
        const logs = Array.isArray(data.result) ? data.result : [];
        if (logs.length === 0) {
          setLookupStatus("notfound"); setResolvedMid(null); setMName("");
        } else {
          const sorted = [...logs].sort((a, b) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)));
          const last = sorted[sorted.length - 1];
          const topics = last.topics.filter(t => t !== null);
          const iface = new ethers.Interface(ROUTER_ABI);
          const parsed = iface.decodeEventLog("MerchantRegistered", last.data, topics);
          setMName(parsed.name);
          setResolvedMid(topics[1]); // merchantId is the 1st indexed param → topics[1]
          setLookupStatus("found");
        }
      } catch (e) {
        if (!cancelled) { console.error("Merchant lookup error:", e); setLookupStatus("notfound"); setResolvedMid(null); setMName(""); }
      }
    })();
    return () => { cancelled = true; };
  }, [merchantAddr]);

  const computedMid = resolvedMid;

  const loadInvoice = async () => {
    if (invoiceId==="") return;
    try {
      const ro       = readProvider();
      const contract = new ethers.Contract(PAYMENT_ROUTER, ROUTER_ABI, ro);
      const inv      = await contract.getInvoice(Number(invoiceId));
      setInvoiceInfo({ amount:ethers.formatUnits(inv.amount,6), paid:inv.paid,
        expired:inv.expiresAt>0&&Number(inv.expiresAt)<Date.now()/1000 });
    } catch(e) { setStatus({ err:"Invoice not found" }); }
  };

  const payInvoice = async () => {
    if (!provider||invoiceId==="") return setStatus({ err:"Enter invoice ID" });
    try {
      setStatus({ info:"Loading invoice…" });
      const freshProvider = new ethers.BrowserProvider(window.ethereum);
      const signer   = await freshProvider.getSigner();
      const ro       = readProvider();
      const contract = new ethers.Contract(PAYMENT_ROUTER, ROUTER_ABI, ro);
      const inv      = await contract.getInvoice(Number(invoiceId));
      setStatus({ info:"Approving token…" });
      const erc20 = new ethers.Contract(inv.token, ERC20_ABI, signer);
      await (await erc20.approve(PAYMENT_ROUTER, inv.amount)).wait();
      setStatus({ info:"Paying invoice with memo…" });
      const memoHash = memo?ethers.keccak256(ethers.toUtf8Bytes(memo)):ethers.ZeroHash;

      // Structured memo for Arc Memo contract
      const structuredMemo = JSON.stringify({
        type:      "invoice_payment",
        invoiceId: invoiceId,
        ref:       memo || "",
        ts:        Date.now(),
        app:       "ArcPay",
      });
      const memoBytes = ethers.toUtf8Bytes(structuredMemo);

      // Encode payInvoice() call
      const router   = new ethers.Contract(PAYMENT_ROUTER, ROUTER_ABI, signer);
      const payData  = router.interface.encodeFunctionData("payInvoice", [Number(invoiceId), memoHash]);

      // Wrap via Arc Memo contract
      const memoContract = new ethers.Contract(MEMO_CONTRACT, MEMO_ABI, signer);
      const tx = await memoContract.execute(PAYMENT_ROUTER, payData, memoBytes);
      await tx.wait();
      setStatus({ ok:`Invoice paid with memo! TX: ${fmt(tx.hash)}` });
      setInvoiceInfo(v=>v?{...v,paid:true}:v);
      onStatsChange?.();
    } catch(e) { setStatus({ err:e.reason||e.shortMessage||e.message?.slice(0,120) }); }
  };

  const payDirect = async () => {
    if (!wallet||!computedMid||!amount) return setStatus({ err:"Fill all fields" });
    try {
      const freshProvider = new ethers.BrowserProvider(window.ethereum);
      const signer    = await freshProvider.getSigner();
      const tokenAddr = token==="USDC"?USDC_ADDRESS:EURC_ADDRESS;
      const parsed    = ethers.parseUnits(amount,6);
      const erc20     = new ethers.Contract(tokenAddr, ERC20_ABI, signer);
      const feeOverrides = {
        maxFeePerGas: ethers.parseUnits("20","gwei"),
        maxPriorityFeePerGas: ethers.parseUnits("1","gwei"),
      };
      const from = await signer.getAddress();
      const allowance = await erc20.allowance(from, PAYMENT_ROUTER);
      if (allowance < parsed) {
        setStatus({ info:"Approving token…" });
        const approveTx = await erc20.approve(PAYMENT_ROUTER, ethers.MaxUint256, feeOverrides);
        await approveTx.wait();
      }
      setStatus({ info:"Sending payment…" });
      const memoHash = memo?ethers.keccak256(ethers.toUtf8Bytes(memo)):ethers.ZeroHash;

      const router = new ethers.Contract(PAYMENT_ROUTER, ROUTER_ABI, signer);
      const tx = await router.pay(computedMid, tokenAddr, parsed, memoHash, feeOverrides);
      await tx.wait();
      setStatus({ ok:`Paid ${amount} ${token}! TX: ${fmt(tx.hash)}` });
      setAmount("");
      onStatsChange?.();
    } catch(e) {
      const rpcMsg = e.info?.error?.message || e.shortMessage || e.reason || e.message;
      setStatus({ err: rpcMsg ? rpcMsg.slice(0,150) : "Unknown error" });
    }
  };

  const payToWallet = async () => {
    if (!wallet||!merchantAddr||!amount) return setStatus({ err:"Fill address and amount" });
    try {
      setStatus({ info:"Sending…" });
      const freshProvider = new ethers.BrowserProvider(window.ethereum);
      const signer    = await freshProvider.getSigner();
      const tokenAddr = token==="USDC"?USDC_ADDRESS:EURC_ADDRESS;
      const parsed    = ethers.parseUnits(amount,6);
      const erc20     = new ethers.Contract(tokenAddr, ERC20_ABI, signer);
      const tx        = await erc20.transfer(merchantAddr, parsed);
      await tx.wait();
      setStatus({ ok:`Sent ${amount} ${token} → ${fmt(merchantAddr)}! TX: ${fmt(tx.hash)}` });
      setAmount("");
    } catch(e) { setStatus({ err:e.reason||e.shortMessage||e.message?.slice(0,120) }); }
  };

  const TokenCol = () => (
    <div style={{ width:100 }}>
      <div style={{ fontSize:11, fontWeight:600, color:C.sub, textTransform:"uppercase", letterSpacing:"0.8px", marginBottom:5 }}>Token</div>
      {["USDC","EURC"].map(t=>(
        <button key={t} onClick={()=>setToken(t)} style={{
          display:"block", width:"100%", padding:"7px 0", marginBottom:5,
          borderRadius:8, border:`1.5px solid ${token===t?C.violet:C.border}`,
          background:token===t?C.violetDim:"transparent",
          color:token===t?C.violet:C.sub,
          fontWeight:600, fontSize:12, cursor:"pointer", fontFamily:"inherit",
        }}>{t}</button>
      ))}
    </div>
  );

  return (
    <div>
      <div style={{ display:"flex", gap:8, marginBottom:14 }}>
        {[{id:"direct",label:"⚡ Via Router"},{id:"invoice",label:"📄 Invoice"},{id:"wallet",label:"👛 To Wallet"}].map(m=>(
          <button key={m.id} onClick={()=>{setMode(m.id);setStatus(null);setInvoiceInfo(null);}} style={{
            flex:1, padding:"10px 0", borderRadius:10,
            border:`1.5px solid ${mode===m.id?C.violet:C.border}`,
            background:mode===m.id?C.violetDim:C.panel,
            color:mode===m.id?C.violet:C.sub,
            fontWeight:600, fontSize:12, cursor:"pointer", fontFamily:"inherit",
          }}>{m.label}</button>
        ))}
      </div>

      {mode==="direct" && (
        <Section title="Pay merchant via Router">
          <Field label="Merchant wallet address" value={merchantAddr} onChange={setMerchantAddr} placeholder="0x…" mono/>
          <Field label="Merchant store name (auto-resolved on-chain)" value={
              lookupStatus==="loading" ? "Looking up…" :
              lookupStatus==="notfound" ? "" :
              mName
            } readOnly placeholder="Enter a valid merchant address above"
            hint={
              lookupStatus==="loading" ? "Checking MerchantRegistered events…" :
              lookupStatus==="notfound" ? "⚠ No registered merchant found at this address" :
              lookupStatus==="found" ? `merchantId: ${fmt(computedMid)}` :
              "Store name is looked up automatically — no typing needed"
            }/>
          <div style={{ display:"flex", gap:10 }}>
            <div style={{ flex:1 }}><Field label="Amount" value={amount} onChange={setAmount} placeholder="0.00"/></div>
            <TokenCol/>
          </div>
          <Field label="Memo (optional)" value={memo} onChange={setMemo} placeholder="Coffee x2"/>
          <Alert status={status}/>
          <Btn onClick={payDirect} disabled={!wallet || !computedMid} style={{ width:"100%" }}>Pay via Router</Btn>
        </Section>
      )}

      {mode==="invoice" && (
        <Section title="Pay by invoice ID">
          <Field label="Invoice ID" value={invoiceId} onChange={v=>{setInvoiceId(v);setInvoiceInfo(null);}} placeholder="0"/>
          {invoiceInfo && (
            <div style={{ background:C.violetDim, borderRadius:8, padding:"12px 14px", marginBottom:12 }}>
              <div style={{ fontSize:14, fontWeight:700, color:C.text, marginBottom:6 }}>{invoiceInfo.amount} USDC</div>
              <div style={{ display:"flex", gap:8, alignItems:"center" }}>
                <span style={{ fontSize:12, color:C.sub }}>Status:</span>
                {invoiceInfo.paid?<Badge color={C.red}>Paid</Badge>
                  :invoiceInfo.expired?<Badge color={C.amber}>Expired</Badge>
                  :<Badge color={C.green}>Open</Badge>}
              </div>
            </div>
          )}
          <Field label="Memo (optional)" value={memo} onChange={setMemo} placeholder="Order #42"/>
          <Alert status={status}/>
          <div style={{ display:"flex", gap:10 }}>
            <Btn onClick={loadInvoice} variant="outline" style={{ flex:1 }}>Load invoice</Btn>
            <Btn onClick={payInvoice} disabled={!wallet||invoiceInfo?.paid} style={{ flex:1 }}>
              {invoiceInfo?.paid?"Already paid":"Pay invoice"}
            </Btn>
          </div>
        </Section>
      )}

      {mode==="wallet" && (
        <Section title="Transfer directly to wallet">
          <Field label="Recipient address" value={merchantAddr} onChange={setMerchantAddr} placeholder="0x…" mono/>
          <div style={{ display:"flex", gap:10 }}>
            <div style={{ flex:1 }}><Field label="Amount" value={amount} onChange={setAmount} placeholder="0.00"/></div>
            <TokenCol/>
          </div>
          <Alert status={status}/>
          <Btn onClick={payToWallet} disabled={!wallet} style={{ width:"100%" }}>Send tokens</Btn>
        </Section>
      )}
    </div>
  );
}

// ── Bridge Tab ────────────────────────────────────────────────────
const BRIDGE_CHAINS = [
  { id:"Ethereum_Sepolia", label:"Ethereum Sepolia", icon:"⟠" },
  { id:"Base_Sepolia",     label:"Base Sepolia",     icon:"🔵" },
  { id:"Arbitrum_Sepolia", label:"Arbitrum Sepolia", icon:"🟣" },
  { id:"Arc_Testnet",      label:"Arc Testnet",      icon:"⚡" },
];

function BridgeTab({ wallet }) {
  const [fromChain, setFromChain] = useState("Base_Sepolia");
  const [toChain,   setToChain]   = useState("Arc_Testnet");
  const [amount,    setAmount]    = useState("");
  const [status,    setStatus]    = useState(null);
  const [steps,     setSteps]     = useState([]);

  const bridge = async () => {
    if (!wallet || !amount) return setStatus({ err:"Connect wallet and enter amount" });
    if (fromChain === toChain) return setStatus({ err:"Source and destination must be different" });
    try {
      setStatus({ info:"Creating wallet adapter…" });
      setSteps([]);

      // Per docs: discover EIP-6963 provider, create adapter
      const adapter = await createViemAdapterFromProvider({ provider: window.ethereum });

      // Subscribe to events
      appKit.on("*", (payload) => {
        console.log("Bridge event:", payload);
      });

      setStatus({ info:`Bridging ${amount} USDC: ${fromChain} → ${toChain}…` });

      let result = await appKit.bridge({
        from: { adapter, chain: fromChain },
        to:   { adapter, chain: toChain },
        amount,
      });

      // Retry once on error per docs recommendation
      if (result.state === "error") {
        setStatus({ info:"Retrying bridge…" });
        result = await appKit.retryBridge(result, { from: adapter, to: adapter });
      }

      if (result.steps) setSteps(result.steps);

      if (result.state === "success") {
        setStatus({ ok:`Bridged ${amount} USDC to ${toChain} successfully!` });
      } else {
        setStatus({ err:`Bridge ended with state: ${result.state}` });
      }
    } catch(e) {
      setStatus({ err: e.message?.slice(0, 200) });
    }
  };

  const ChainSelect = ({ label, value, onChange, exclude }) => (
    <div style={{ flex:1 }}>
      <div style={{ fontSize:11, fontWeight:600, color:C.sub, textTransform:"uppercase", letterSpacing:"0.8px", marginBottom:6 }}>{label}</div>
      <select value={value} onChange={e=>onChange(e.target.value)}
        style={{ width:"100%", padding:"10px 13px", borderRadius:10, fontSize:13,
          border:`1.5px solid ${C.border}`, background:C.bg, color:C.text,
          outline:"none", cursor:"pointer", fontFamily:"inherit" }}>
        {BRIDGE_CHAINS.filter(c=>c.id!==exclude).map(c=>(
          <option key={c.id} value={c.id}>{c.icon} {c.label}</option>
        ))}
      </select>
    </div>
  );

  return (
    <div>
      <Section title="🌉 Bridge USDC to Arc" right={<Badge color={C.violet}>CCTP v2</Badge>}>
        <div style={{ background:C.violetDim, borderRadius:10, padding:"12px 14px", marginBottom:16, fontSize:12, color:C.sub, lineHeight:1.6 }}>
          Bridge native USDC from any supported chain to Arc Testnet via <strong style={{ color:C.violet }}>Circle CCTP v2</strong>.
          No wrapping — 1:1 native USDC arrives on Arc. Make sure your wallet has USDC + gas on the source chain.
        </div>

        <div style={{ display:"flex", gap:12, marginBottom:16, alignItems:"flex-end" }}>
          <ChainSelect label="From chain" value={fromChain} onChange={setFromChain} exclude={toChain}/>
          <div style={{ fontSize:20, paddingBottom:12, color:C.muted, fontWeight:300 }}>→</div>
          <ChainSelect label="To chain" value={toChain} onChange={setToChain} exclude={fromChain}/>
        </div>

        <Field label="Amount (USDC)" value={amount} onChange={setAmount} placeholder="1.00"
          hint="Min 1 USDC. Make sure source wallet has USDC + gas for source chain."/>

        <Alert status={status}/>
        <Btn onClick={bridge} disabled={!wallet} style={{ width:"100%" }}>
          Bridge {amount||"USDC"} → {BRIDGE_CHAINS.find(c=>c.id===toChain)?.icon} {BRIDGE_CHAINS.find(c=>c.id===toChain)?.label}
        </Btn>
      </Section>

      {steps.length > 0 && (
        <Section title="Bridge progress">
          {steps.map((step, i) => (
            <div key={i} style={{ display:"flex", alignItems:"center", gap:10, padding:"10px 0",
              borderBottom:i<steps.length-1?`1px solid ${C.border}`:"none" }}>
              <span style={{ fontSize:18, minWidth:24 }}>
                {step.state==="success"?"✅":step.state==="pending"?"⏳":"⭕"}
              </span>
              <div style={{ flex:1 }}>
                <div style={{ fontSize:13, fontWeight:600, color:C.text, textTransform:"capitalize" }}>{step.name}</div>
                {step.txHash && <div style={{ fontSize:11, fontFamily:"monospace", color:C.muted }}>{fmt(step.txHash)}</div>}
              </div>
              {step.explorerUrl && (
                <a href={step.explorerUrl} target="_blank" rel="noopener noreferrer"
                  style={{ fontSize:11, color:C.violet, textDecoration:"none", fontWeight:600, whiteSpace:"nowrap" }}>
                  View tx →
                </a>
              )}
            </div>
          ))}
        </Section>
      )}
    </div>
  );
}

// ── Agent Tab ─────────────────────────────────────────────────────
function AgentTab({ wallet, provider }) {
  const [metadataUri, setMetadataUri] = useState("ipfs://bafkreibdi6623n3xpf7ymk62ckb4bo75o3qemwkpfvp5i25j66itxvsoei");
  const [status,      setStatus]      = useState(null);
  const [identity,    setIdentity]    = useState(null);
  const [checkAddr,   setCheckAddr]   = useState("");

  const registerIdentity = async () => {
    if (!provider||!metadataUri) return setStatus({ err:"Enter metadata URI" });
    try {
      setStatus({ info:"Registering ERC-8004 identity…" });
      const signer   = await provider.getSigner();
      const contract = new ethers.Contract(IDENTITY_REGISTRY, IDENTITY_ABI, signer);
      const tx       = await contract.register(metadataUri);
      setStatus({ info:"Confirming on Arc…" });
      await tx.wait();
      setStatus({ ok:`Agent identity registered! TX: ${fmt(tx.hash)}` });
    } catch(e) { setStatus({ err:e.reason||e.shortMessage||e.message?.slice(0,120) }); }
  };

  const loadIdentity = async () => {
    const addr = checkAddr||wallet;
    if (!addr) return;
    try {
      const ro       = readProvider();
      const contract = new ethers.Contract(IDENTITY_REGISTRY, IDENTITY_ABI, ro);
      const bal      = await contract.balanceOf(addr);
      if (Number(bal)===0) { setStatus({ err:"No identity found" }); setIdentity(null); return; }
      const tokenId  = await contract.tokenOfOwnerByIndex(addr,0);
      const uri      = await contract.tokenURI(tokenId);
      setIdentity({ tokenId:tokenId.toString(), uri, addr });
      setStatus(null);
    } catch(e) { setStatus({ err:"Could not load: "+e.message?.slice(0,60) }); }
  };

  return (
    <div>
      <Section title="Register AI agent identity" right={<Badge color={C.amber}>ERC-8004</Badge>}>
        <div style={{ background:C.violetDim, borderRadius:10, padding:"12px 14px", marginBottom:16 }}>
          <div style={{ fontWeight:600, color:C.violet, fontSize:13, marginBottom:4 }}>What is ERC-8004?</div>
          <div style={{ fontSize:12, color:C.sub, lineHeight:1.5 }}>Arc's standard for AI agent onchain identity. Register a metadata URI → get an NFT identity token → build reputation on-chain.</div>
        </div>
        <Field label="Metadata URI (IPFS)" value={metadataUri} onChange={setMetadataUri} placeholder="ipfs://…" hint="JSON with agent name, capabilities, version"/>
        <Alert status={status}/>
        <Btn onClick={registerIdentity} disabled={!wallet} style={{ width:"100%" }}>Register identity on Arc</Btn>
      </Section>

      <Section title="Check agent identity">
        <Field label="Wallet address (leave blank for yours)" value={checkAddr} onChange={setCheckAddr} placeholder={wallet||"0x…"} mono/>
        <Btn onClick={loadIdentity} variant="ghost" style={{ width:"100%", marginBottom:4 }}>Load identity</Btn>
        {identity && (
          <div className="arc-card" style={{ background:"rgba(255,255,255,0.85)", backdropFilter:"blur(12px)",
            WebkitBackdropFilter:"blur(12px)", borderRadius:16, padding:16,
            border:"1px solid rgba(255,255,255,0.5)", marginTop:12,
            boxShadow:"0 4px 16px rgba(5,8,17,0.1)" }}>
            <div style={{ display:"flex", alignItems:"center", gap:11, marginBottom:12 }}>
              <div style={{ width:40, height:40, borderRadius:99, background:C.gradient,
                display:"flex", alignItems:"center", justifyContent:"center", fontSize:17, color:"#fff",
                fontWeight:700, boxShadow:"0 1px 3px rgba(47,111,237,0.3)" }}>🤖</div>
              <div>
                <div style={{ fontSize:14, fontWeight:700, color:C.text }}>Agent #{identity.tokenId}</div>
                <div style={{ fontSize:11, color:C.muted, fontFamily:C.mono }}>{fmt(identity.addr)}</div>
              </div>
              <span style={{ marginLeft:"auto" }}><Badge color={C.amber}>ERC-8004</Badge></span>
            </div>
            <div style={{ fontSize:11, color:C.muted, textTransform:"uppercase", letterSpacing:"0.8px", marginBottom:3 }}>Metadata URI</div>
            <div style={{ fontSize:11, fontFamily:C.mono, color:C.text, wordBreak:"break-all",
              background:C.violetDim, borderRadius:8, padding:"8px 10px", marginBottom:10 }}>{identity.uri}</div>
            <a href={`https://testnet.arcscan.app/token/${IDENTITY_REGISTRY}/instance/${identity.tokenId}`}
              target="_blank" rel="noopener noreferrer"
              style={{ display:"block", fontSize:12, color:C.violet, textDecoration:"none", fontWeight:600,
                textAlign:"center", paddingTop:10, borderTop:`1px solid ${C.border}` }}>
              View on Arc Explorer →
            </a>
          </div>
        )}
      </Section>

      <Section title="Deployed contracts">
        {[
          { label:"PaymentRouter",               addr:PAYMENT_ROUTER,      color:C.violet },
          { label:"IdentityRegistry (ERC-8004)",  addr:IDENTITY_REGISTRY,   color:C.amber  },
          { label:"ReputationRegistry (ERC-8004)",addr:REPUTATION_REGISTRY, color:C.pink   },
          { label:"USDC (Arc native)",            addr:USDC_ADDRESS,        color:C.green  },
        ].map(({ label, addr, color })=>(
          <div key={label} style={{ display:"flex", justifyContent:"space-between", alignItems:"center",
            background:C.bg, borderRadius:10, padding:"10px 13px", border:`1px solid ${C.border}`, marginBottom:8 }}>
            <div>
              <div style={{ fontSize:11, fontWeight:600, color:C.sub }}>{label}</div>
              <div style={{ fontSize:11, fontFamily:"monospace", color:C.text, marginTop:1 }}>{addr}</div>
            </div>
            <button onClick={()=>navigator.clipboard.writeText(addr)} style={{
              fontSize:11, color:C.muted, background:"none", border:"none", cursor:"pointer" }}>📋</button>
          </div>
        ))}
      </Section>
    </div>
  );
}


// ── x402 Tab ──────────────────────────────────────────────────────
const X402_SERVER = "http://localhost:3001";

const X402_ENDPOINTS = [
  { id:"price",   method:"GET",  path:"/api/price",   label:"💰 Crypto Prices", price:"$0.01",  desc:"Real-time price data" },
  { id:"weather", method:"GET",  path:"/api/weather", label:"🌤 Weather",        price:"$0.005", desc:"Weather in HCMC"      },
  { id:"ai",      method:"POST", path:"/api/ai",      label:"🤖 AI Assistant",  price:"$0.02",  desc:"Pay-per-question AI"  },
];

function X402Tab({ wallet, provider }) {
  const [selected,   setSelected]   = useState("price");
  const [question,   setQuestion]   = useState("");
  const [status,     setStatus]     = useState(null);
  const [result,     setResult]     = useState(null);
  const [serverInfo, setServerInfo] = useState(null);

  // Load server info on mount
  useEffect(() => {
    fetch(X402_SERVER + "/health")
      .then(r => r.json())
      .then(setServerInfo)
      .catch(() => setServerInfo(null));
  }, []);

  const callEndpoint = async () => {
    if (!provider || !wallet) return setStatus({ err: "Connect wallet first" });
    const ep = X402_ENDPOINTS.find(e => e.id === selected);
    if (!ep) return;

    try {
      setStatus({ info: `Calling ${ep.path} — checking price…` });
      setResult(null);

      // Step 1: Initial request to get 402 + payment instructions
      const initRes = await fetch(X402_SERVER + ep.path, {
        method: ep.method,
        headers: { "Content-Type": "application/json" },
        body: ep.method === "POST" ? JSON.stringify({ question: question || "What is Arc?" }) : undefined,
      });

      if (initRes.status !== 402) {
        const data = await initRes.json();
        setResult(data);
        setStatus({ ok: "Response received (no payment needed)" });
        return;
      }

      const paymentReq = await initRes.json();
      const accept = paymentReq.accepts?.[0];
      if (!accept) throw new Error("No payment instructions received");

      setStatus({ info: `Server requires ${ep.price} USDC — approving…` });

      // Step 2: Create EIP-3009 payment authorization
      const signer   = await provider.getSigner();
      const from     = await signer.getAddress();
      const amount   = BigInt(accept.maxAmountRequired);
      const deadline = Math.floor(Date.now() / 1000) + 300;
      const nonce    = ethers.hexlify(ethers.randomBytes(32));

      // Sign EIP-712 transferWithAuthorization
      const domain = {
        name:              "USD Coin",
        version:           "2",
        chainId:           ARC_CHAIN_ID_BIG,
        verifyingContract: USDC_ADDRESS,
      };
      const types = {
        TransferWithAuthorization: [
          { name: "from",        type: "address" },
          { name: "to",          type: "address" },
          { name: "value",       type: "uint256" },
          { name: "validAfter",  type: "uint256" },
          { name: "validBefore", type: "uint256" },
          { name: "nonce",       type: "bytes32" },
        ],
      };
      const message = {
        from,
        to:          MERCHANT_WALLET,
        value:       amount,
        validAfter:  0,
        validBefore: deadline,
        nonce,
      };

      setStatus({ info: "Signing payment authorization…" });
      const signature = await signer.signTypedData(domain, types, message);
      const { v, r, s } = ethers.Signature.from(signature);

      // Step 3: Build X-PAYMENT header
      const paymentPayload = {
        from,
        to:          MERCHANT_WALLET,
        value:       amount.toString(),
        validAfter:  "0",
        validBefore: deadline.toString(),
        nonce,
        v, r, s,
        signature,
        scheme:  "exact",
        network: `eip155:${Number(ARC_CHAIN_ID_BIG)}`,
      };
      const xPayment = btoa(unescape(encodeURIComponent(JSON.stringify(paymentPayload))));

      setStatus({ info: "Sending payment + request…" });

      // Step 4: Retry with X-PAYMENT header
      const paidRes = await fetch(X402_SERVER + ep.path, {
        method:  ep.method,
        headers: {
          "Content-Type": "application/json",
          "X-PAYMENT":     xPayment,
        },
        body: ep.method === "POST" ? JSON.stringify({ question: question || "What is Arc?" }) : undefined,
      });

      if (!paidRes.ok) {
        const err = await paidRes.json();
        throw new Error(err.error || "Payment rejected");
      }

      const data = await paidRes.json();
      setResult(data);
      setStatus({ ok: `✓ Paid ${ep.price} USDC via x402 — data received!` });

    } catch(e) {
      setStatus({ err: e.message?.slice(0, 150) });
    }
  };

  const ep = X402_ENDPOINTS.find(e => e.id === selected);

  return (
    <div>
      {/* Server status */}
      <div style={{ background: serverInfo ? "#ECFDF5" : "#FEF2F2",
        border: `1px solid ${serverInfo ? C.green+"33" : C.red+"33"}`,
        borderRadius:10, padding:"10px 14px", marginBottom:14,
        display:"flex", alignItems:"center", gap:8, fontSize:12 }}>
        <span style={{ fontSize:16 }}>{serverInfo ? "🟢" : "🔴"}</span>
        <div>
          <span style={{ fontWeight:600, color: serverInfo ? C.green : C.red }}>
            {serverInfo ? "x402 Server Online" : "x402 Server Offline"}
          </span>
          <span style={{ color:C.muted, marginLeft:8 }}>localhost:3001</span>
        </div>
        {serverInfo && (
          <span style={{ marginLeft:"auto", color:C.muted, fontSize:11 }}>
            {serverInfo.endpoints?.length} paid endpoints
          </span>
        )}
      </div>

      <Section title="🔌 x402 Pay-per-use APIs" right={<Badge color={C.violet}>x402</Badge>}>
        <div style={{ background:C.violetDim, borderRadius:10, padding:"10px 14px", marginBottom:16, fontSize:12, color:C.sub, lineHeight:1.6 }}>
          <strong style={{ color:C.violet }}>How x402 works:</strong> Agent calls API → server returns 402 → agent signs EIP-3009 payment → retries with X-PAYMENT header → gets data. No account, no API key — just USDC.
        </div>

        {/* Endpoint selector */}
        <div style={{ display:"flex", gap:8, marginBottom:16 }}>
          {X402_ENDPOINTS.map(e => (
            <button key={e.id} onClick={()=>{setSelected(e.id);setResult(null);setStatus(null);}} style={{
              flex:1, padding:"10px 8px", borderRadius:10,
              border:`1.5px solid ${selected===e.id?C.violet:C.border}`,
              background:selected===e.id?C.violetDim:C.panel,
              color:selected===e.id?C.violet:C.sub,
              fontWeight:600, fontSize:11, cursor:"pointer", fontFamily:"inherit",
              textAlign:"center",
            }}>
              <div>{e.label}</div>
              <div style={{ fontSize:10, color:selected===e.id?C.violet:C.muted, marginTop:2 }}>{e.price}</div>
            </button>
          ))}
        </div>

        {/* Question input for AI */}
        {selected === "ai" && (
          <Field label="Your question" value={question} onChange={setQuestion}
            placeholder="What is Arc? What is x402? What is ArcPay?"
            hint="Ask anything — $0.02 USDC per question"/>
        )}

        {/* Payment flow visualization */}
        <div style={{ display:"flex", alignItems:"center", gap:6, marginBottom:16, padding:"10px 14px",
          background:C.bg, borderRadius:10, border:`1px solid ${C.border}`, fontSize:11 }}>
          <span style={{ color:C.sub }}>Flow:</span>
          <Badge color={C.muted}>1. Call API</Badge>
          <span style={{ color:C.muted }}>→</span>
          <Badge color={C.amber}>2. Get 402</Badge>
          <span style={{ color:C.muted }}>→</span>
          <Badge color={C.violet}>3. Sign EIP-3009</Badge>
          <span style={{ color:C.muted }}>→</span>
          <Badge color={C.green}>4. Get data</Badge>
        </div>

        <Alert status={status}/>
        <Btn onClick={callEndpoint} disabled={!wallet} style={{ width:"100%" }}>
          {ep ? `Pay ${ep.price} USDC & call ${ep.path}` : "Select endpoint"}
        </Btn>
      </Section>

      {/* Result display */}
      {result && (
        <Section title="API Response" right={<Badge color={C.green}>200 OK</Badge>}>
          <div style={{ display:"flex", gap:8, marginBottom:12 }}>
            <Badge color={C.violet}>x402</Badge>
            <Badge color={C.green}>Paid: {result.cost}</Badge>
            <Badge color={C.sub}>Arc Testnet</Badge>
          </div>
          <pre style={{ background:C.bg, border:`1px solid ${C.border}`, borderRadius:10,
            padding:14, fontSize:11, overflow:"auto", color:C.text,
            fontFamily:"'SF Mono','Fira Code',monospace", maxHeight:300, whiteSpace:"pre-wrap" }}>
            {JSON.stringify(result.data, null, 2)}
          </pre>
          {result.paidBy && (
            <div style={{ marginTop:8, fontSize:11, color:C.muted }}>
              Paid by: <span style={{ fontFamily:"monospace", color:C.violet }}>{fmt(result.paidBy)}</span>
            </div>
          )}
        </Section>
      )}

      {/* Info */}
      <Section title="About x402 on Arc">
        <div style={{ display:"flex", flexDirection:"column", gap:10 }}>
          {[
            { icon:"⚡", title:"Sub-second settlement", desc:"Arc's 0.48s finality makes micropayments viable — no waiting." },
            { icon:"💳", title:"USDC as gas", desc:"No ETH needed. Agents pay for API calls in USDC — one token for everything." },
            { icon:"🤖", title:"Agent-native", desc:"AI agents autonomously discover pricing, sign payments, and access data — no human needed." },
            { icon:"🔑", title:"No API key", desc:"x402 replaces API keys with cryptographic payments. Anyone with USDC can access." },
          ].map(({ icon, title, desc }) => (
            <div key={title} style={{ display:"flex", gap:12, padding:"10px 0", borderBottom:`1px solid ${C.border}` }}>
              <span style={{ fontSize:20, minWidth:28 }}>{icon}</span>
              <div>
                <div style={{ fontSize:13, fontWeight:600, color:C.text }}>{title}</div>
                <div style={{ fontSize:12, color:C.sub, marginTop:2 }}>{desc}</div>
              </div>
            </div>
          ))}
        </div>
      </Section>
    </div>
  );
}

// ── Stats Hook ────────────────────────────────────────────────────
function useChainStats() {
  const [stats, setStats] = useState({ merchants:0, invoices:0, settlements:0, volume:"$0.00" });

  const refresh = useCallback(async () => {
    try {
      const ro       = readProvider();
      const contract = new ethers.Contract(PAYMENT_ROUTER, ROUTER_ABI, ro);
      const nextId   = await contract.nextInvoiceId();
      const invoices = Number(nextId);
      const direct   = await queryEventsPaginated(contract, contract.filters.DirectPayment());
      const settled  = await queryEventsPaginated(contract, contract.filters.PaymentSettled());
      const merged   = [...direct, ...settled];
      const merchantSet = new Set(merged.map(e=>e.args.merchantId));
      let total = 0n;
      merged.forEach(e => { try { total += e.args.netAmount; } catch{} });
      const volume = "$"+Number(ethers.formatUnits(total,6)).toLocaleString("en-US",{ maximumFractionDigits:2 });
      setStats({ merchants:merchantSet.size, invoices, settlements:merged.length, volume });
    } catch(e) { /* silent */ }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);
  return { stats, refresh };
}

// ── Main App ──────────────────────────────────────────────────────
export default function App() {
  const [tab,        setTab]        = useState("about");
  const [wallet,     setWallet]     = useState(null);
  const [balance,    setBalance]    = useState(null);
  const [provider,   setProvider]   = useState(null);
  const [connecting, setConnecting] = useState(false);
  const [networkOk,  setNetworkOk]  = useState(false);
  const { stats, refresh: refreshStats } = useChainStats();

  useEffect(() => {
    if (!window.ethereum) return;
    const onChain    = () => { setWallet(null); setProvider(null); setBalance(null); setNetworkOk(false); };
    const onAccounts = (a) => { if (a.length===0) onChain(); };
    window.ethereum.on("chainChanged",    onChain);
    window.ethereum.on("accountsChanged", onAccounts);
    return () => {
      window.ethereum.removeListener("chainChanged",    onChain);
      window.ethereum.removeListener("accountsChanged", onAccounts);
    };
  }, []);

  const disconnect = () => { setWallet(null); setProvider(null); setBalance(null); setNetworkOk(false); };

  const connect = async () => {
    if (!window.ethereum) return alert("MetaMask not found");
    setConnecting(true);
    try {
      await window.ethereum.request({ method:"eth_requestAccounts" });
      const prov    = new ethers.BrowserProvider(window.ethereum);
      const network = await prov.getNetwork();
      const onArc   = network.chainId === ARC_CHAIN_ID_BIG;
      if (!onArc) {
        try {
          await window.ethereum.request({ method:"wallet_switchEthereumChain", params:[{ chainId:ARC_CHAIN_ID_HEX }] });
        } catch(err) {
          if (err.code===4902) {
            await window.ethereum.request({ method:"wallet_addEthereumChain", params:[{
              chainId:ARC_CHAIN_ID_HEX, chainName:"Arc Testnet",
              nativeCurrency:{ name:"USDC", symbol:"USDC", decimals:18 },
              rpcUrls:[ARC_RPC], blockExplorerUrls:["https://testnet.arcscan.app"],
            }]});
          }
        }
        await new Promise(r=>setTimeout(r,800));
      }
      const prov2    = new ethers.BrowserProvider(window.ethereum);
      const network2 = await prov2.getNetwork();
      const signer   = await prov2.getSigner();
      const addr     = await signer.getAddress();
      setWallet(addr); setProvider(prov2);
      setNetworkOk(true); // Skip chain check
      try {
        const erc20 = new ethers.Contract(USDC_ADDRESS, ERC20_ABI, prov2);
        const bal   = await erc20.balanceOf(addr);
        setBalance(Number(ethers.formatUnits(bal,6)).toFixed(2));
      } catch { setBalance("N/A"); }
    } catch(e) { console.error("Connect error:", e); }
    setConnecting(false);
  };

  const tabs = [
    { id:"about",    label:"About",    icon:"📖" },
    { id:"merchant", label:"Merchant", icon:"🏪" },
    { id:"payer",    label:"Pay",      icon:"💳" },
    { id:"bridge",   label:"Bridge",   icon:"🌉" },
    { id:"x402",     label:"x402",     icon:"🔌" },
    { id:"agent",    label:"Agent",    icon:"🤖" },
  ];

  const statItems = [
    { label:"Merchants",   value:stats.merchants   },
    { label:"Invoices",    value:stats.invoices    },
    { label:"Settlements", value:stats.settlements },
    { label:"Volume",      value:stats.volume      },
  ];

  return (
    <div style={{ minHeight:"100vh", fontFamily:"'Inter',system-ui,sans-serif", color:C.text,
      backgroundColor:C.bg, position:"relative" }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600;700&display=swap');
        *{box-sizing:border-box;margin:0;padding:0;}
        ::-webkit-scrollbar{width:4px;}
        ::-webkit-scrollbar-thumb{background:#D1D5DB;border-radius:99px;}
        input::placeholder,select{color:#9CA3AF;}
        button{transition:transform 0.12s ease, box-shadow 0.12s ease, opacity 0.12s ease, background 0.15s ease, border-color 0.15s ease;}
        button:active{transform:scale(0.97);}
        button:focus-visible, input:focus-visible, select:focus-visible{
          outline:2px solid ${C.violet}; outline-offset:2px;
        }
        input, select{transition:border-color 0.15s ease, background 0.15s ease;}
        .arc-card{transition:box-shadow 0.2s ease, transform 0.2s ease;}
        .arc-card:hover{box-shadow:0 4px 16px rgba(15,22,41,0.08); transform:translateY(-1px);}
        .live-dot{
          display:inline-block; width:6px; height:6px; border-radius:99px;
          background:#1FB574; box-shadow:0 0 0 rgba(31,181,116,0.5);
          animation:pulse 2s ease-in-out infinite;
        }
        @keyframes pulse{
          0%{box-shadow:0 0 0 0 rgba(31,181,116,0.5);}
          70%{box-shadow:0 0 0 6px rgba(31,181,116,0);}
          100%{box-shadow:0 0 0 0 rgba(31,181,116,0);}
        }
        .tab-fade{animation:fadeIn 0.25s ease;}
        @keyframes fadeIn{
          from{opacity:0; transform:translateY(4px);}
          to{opacity:1; transform:translateY(0);}
        }
        .stat-num{font-variant-numeric:tabular-nums; letter-spacing:-0.02em;}
        .border-beam{
          position:absolute; inset:-100%;
          background:conic-gradient(from 0deg, transparent 0%, transparent 74%, #2F6FED 85%, #1FB574 92%, transparent 100%);
          animation:beam-spin 2.5s linear infinite;
        }
        @keyframes beam-spin{ to{ transform:rotate(360deg); } }
        .shimmer-sweep{
          position:absolute; top:0; left:-60%; width:40%; height:100%;
          background:linear-gradient(120deg, transparent 0%, rgba(255,255,255,0.45) 50%, transparent 100%);
          transform:skewX(-20deg);
          animation:shimmer-slide 2.8s ease-in-out infinite;
        }
        @keyframes shimmer-slide{
          0%{ left:-60%; }
          55%{ left:130%; }
          100%{ left:130%; }
        }
        .ripple-rings{
          position:absolute; top:50%; left:50%; width:0; height:0;
        }
        .ripple-rings span{
          position:absolute; top:0; left:0; border-radius:99px;
          border:1px solid rgba(47,111,237,0.35);
          transform:translate(-50%,-50%); opacity:0;
          animation:ripple-grow 3.6s ease-out infinite;
        }
        .ripple-rings span:nth-child(1){ animation-delay:0s; }
        .ripple-rings span:nth-child(2){ animation-delay:0.9s; }
        .ripple-rings span:nth-child(3){ animation-delay:1.8s; }
        .ripple-rings span:nth-child(4){ animation-delay:2.7s; }
        @keyframes ripple-grow{
          0%{ width:20px; height:20px; opacity:0.55; }
          100%{ width:520px; height:520px; opacity:0; }
        }
        .gradient-blob{ position:absolute; width:60%; height:60%; border-radius:50%;
          mix-blend-mode:hard-light; filter:blur(70px); pointer-events:none; }
        .blob-a{ background:radial-gradient(circle at center, rgba(47,111,237,0.55), transparent 60%);
          top:-15%; left:-10%; animation:blobA 20s ease-in-out infinite; }
        .blob-b{ background:radial-gradient(circle at center, rgba(31,181,116,0.5), transparent 60%);
          bottom:-20%; right:-10%; animation:blobB 24s ease-in-out infinite; }
        .blob-c{ background:radial-gradient(circle at center, rgba(100,140,255,0.35), transparent 60%);
          top:30%; left:35%; animation:blobC 28s ease-in-out infinite; }
        @keyframes blobA{ 0%,100%{ transform:translate(0,0) scale(1); } 50%{ transform:translate(12%,18%) scale(1.2); } }
        @keyframes blobB{ 0%,100%{ transform:translate(0,0) scale(1); } 50%{ transform:translate(-14%,-12%) scale(1.15); } }
        @keyframes blobC{ 0%,100%{ transform:translate(0,0) scale(1); } 50%{ transform:translate(-10%,10%) scale(0.9); } }
        .corner-bracket::before, .corner-bracket::after,
        .corner-bracket span.bl, .corner-bracket span.br{ content:""; }
        .corner-bracket{ position:relative; }
        .corner-bracket::before{
          position:absolute; top:-1px; left:-1px; width:8px; height:8px;
          border-top:2px solid ${C.violet}; border-left:2px solid ${C.violet};
        }
        .corner-bracket::after{
          position:absolute; bottom:-1px; right:-1px; width:8px; height:8px;
          border-bottom:2px solid ${C.violet2}; border-right:2px solid ${C.violet2};
        }
        @media(prefers-reduced-motion: reduce){
          *{animation:none!important; transition:none!important;}
        }
        @media(max-width:600px){
          .nav-balance{display:none!important;}
          .stats-grid{gap:8px!important;padding:10px 16px!important;}
          .stat-pad{padding:0 10px!important;}
          .main-content{padding:16px 16px 40px!important;}
          .tab-label{display:none;}
          .feature-grid-3col{grid-template-columns:repeat(2,1fr)!important;}
        }
      `}</style>

      <AnimatedGradientBG/>
      <div style={{ position:"relative", zIndex:1 }}>
      <nav style={{ background:C.navy, position:"relative", overflow:"hidden" }}>
        <div style={{ position:"absolute", top:-40, right:-10, width:180, height:140,
          background:C.gradient, clipPath:"polygon(60% 0%, 100% 0%, 40% 100%, 0% 100%)",
          opacity:0.16, pointerEvents:"none" }}/>
        <div style={{ maxWidth:900, margin:"0 auto", padding:"0 24px", position:"relative",
          display:"flex", alignItems:"center", justifyContent:"space-between", height:56 }}>
          <div style={{ display:"flex", alignItems:"center", gap:10 }}>
            <div style={{ width:28, height:28, borderRadius:7, background:C.gradient,
              display:"flex", alignItems:"center", justifyContent:"center",
              fontWeight:700, color:"#fff", fontSize:14 }}>A</div>
            <span style={{ fontSize:16, fontWeight:700, color:"#fff", letterSpacing:"-0.02em" }}>ArcPay</span>
            <span style={{ fontSize:10, background:"#FFFFFF18", color:"#FFFFFF88",
              borderRadius:20, padding:"2px 8px 2px 6px", fontWeight:600,
              display:"inline-flex", alignItems:"center", gap:5 }}>
              <span className="live-dot"/>TESTNET
            </span>
          </div>
          <div style={{ display:"flex", alignItems:"center", gap:8 }}>
            {wallet ? (
              <>
                <div className="nav-balance" style={{ textAlign:"right" }}>
                  <div style={{ fontSize:12, fontFamily:"monospace", color:networkOk?"#6EE7B7":"#FCA5A5" }}>
                    {networkOk?"✓ ":"⚠ "}{fmt(wallet)}
                  </div>
                  <div style={{ fontSize:10, color:"#FFFFFF66" }}>{balance} USDC</div>
                </div>
                <Btn onClick={disconnect} variant="danger" small>Disconnect</Btn>
              </>
            ) : (
              <div style={{ position:"relative", borderRadius:12, padding:2, overflow:"hidden" }}>
                <div className="border-beam"/>
                <Btn onClick={connect} small disabled={connecting}
                  style={{ position:"relative", background:C.navy, color:"#fff", border:"none", borderRadius:10 }}>
                  {connecting?"Connecting…":"⚡ Connect wallet"}
                </Btn>
              </div>
            )}
          </div>
        </div>
      </nav>

      {wallet && !networkOk && (
        <div style={{ background:"#FEF3C7", borderBottom:"1px solid #FDE68A",
          padding:"10px 24px", textAlign:"center", fontSize:13, color:C.amber, fontWeight:600 }}>
          ⚠ Wrong network — please switch to Arc Testnet in MetaMask
        </div>
      )}

      <div style={{ background:C.navyMid }}>
        <div className="stats-grid" style={{ maxWidth:900, margin:"0 auto", padding:"12px 24px",
          display:"flex", justifyContent:"center", alignItems:"center" }}>
          {statItems.map(({label,value},i)=>(
            <div key={label} style={{ display:"flex", alignItems:"center" }}>
              <div className="stat-pad" style={{ textAlign:"center", padding:"0 28px" }}>
                <div className="stat-num" style={{ fontSize:26, fontWeight:800, color:"#fff", fontFamily:C.mono, letterSpacing:"-0.03em" }}>{value}</div>
                <div style={{ fontSize:9, color:"#FFFFFF55", textTransform:"uppercase", letterSpacing:"1.4px", marginTop:3 }}>{label}</div>
              </div>
              {i<3 && <div style={{ width:1, height:32, background:"#FFFFFF18" }}/>}
            </div>
          ))}
          <button onClick={refreshStats} style={{ marginLeft:12, background:"none",
            border:`1px solid #FFFFFF22`, color:"#FFFFFF55", borderRadius:8,
            padding:"4px 8px", cursor:"pointer", fontSize:11 }}>↻</button>
        </div>
      </div>

      <div style={{ background:C.panel, borderBottom:`1px solid ${C.border}`, position:"sticky", top:0, zIndex:50 }}>
        <div style={{ maxWidth:900, margin:"0 auto", padding:"0 24px", display:"flex", alignItems:"center", justifyContent:"space-between" }}>
          <div style={{ display:"flex" }}>
          {tabs.map(t=>(
            <button key={t.id} onClick={()=>setTab(t.id)} style={{
              padding:"14px 18px", border:"none", position:"relative",
              background:tab===t.id?C.violetLt:"transparent",
              cursor:"pointer", fontFamily:"inherit", fontWeight:600, fontSize:14,
              color:tab===t.id?C.violet:C.muted,
              display:"flex", alignItems:"center", gap:6,
            }}>
              <span>{t.icon}</span>
              <span className="tab-label">{t.label}</span>
              {tab===t.id && <span style={{ position:"absolute", left:0, right:0, bottom:0,
                height:3, background:C.gradient }}/>}
            </button>
          ))}
          </div>
          <div className="tab-label" style={{ display:"flex", alignItems:"center", gap:6, fontSize:11,
            color:C.muted, fontWeight:600 }}>
            <span className="live-dot"/>Arc Testnet · Live
          </div>
        </div>
      </div>

      <div className="main-content" style={{ maxWidth:900, margin:"0 auto", padding:"24px 24px 60px" }}>
        <div key={tab} className="tab-fade">
          {tab==="about"    && <AboutTab onGetStarted={wallet ? ()=>setTab("merchant") : connect} connected={!!wallet}/>}
          {tab==="merchant" && <MerchantTab wallet={wallet} provider={provider} onStatsChange={refreshStats}/>}
          {tab==="payer"    && <PayerTab    wallet={wallet} provider={provider} onStatsChange={refreshStats}/>}
          {tab==="bridge"   && <BridgeTab   wallet={wallet}/>}
          {tab==="agent"    && <AgentTab    wallet={wallet} provider={provider}/>}
          {tab==="x402"     && <X402Tab     wallet={wallet} provider={provider}/>}
        </div>
      </div>

      <div style={{ borderTop:`1px solid ${C.border}`, padding:"14px 24px",
        display:"flex", justifyContent:"center", gap:16, fontSize:11, color:C.muted, flexWrap:"wrap" }}>
        <span>Arc L1 · Chain 5042002</span><span>·</span>
        <span>USDC 0x3600…0000</span><span>·</span>
        <span>rpc.testnet.arc.network</span><span>·</span>
        <Badge color={C.amber}>ERC-8004/8183</Badge>
      </div>
      </div>
    </div>
  );
}