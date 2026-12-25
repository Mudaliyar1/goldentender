// Each festival has its own background choreography.
(() => {
  const canvas = document.querySelector('[data-festival-canvas]');
  const home = canvas?.closest('.seasonal-theme');
  const ctx = canvas?.getContext('2d', { alpha: true });
  if (!canvas || !home || !ctx) return;
  const editions = {
    diwali: ['#E4A12E','#F6CF71','#BC6531'], holi: ['#D65B97','#936ED2','#55A6BC'],
    navratri: ['#C75379','#E6A638','#8051A4'], dussehra: ['#D48329','#E6B856','#A54D2F'],
    'ganesh-chaturthi': ['#D57349','#EAB64D','#BB6483'], onam: ['#D6AC35','#77A04A','#DC8041'],
    pongal: ['#CF8C30','#E3BA57','#B66D36'], 'makar-sankranti': ['#559FC8','#E99A42','#B96B9B'],
    baisakhi: ['#C9962A','#E0BB52','#78A04F'], bihu: ['#C45E4A','#E2A15D','#9D684A'],
    'durga-puja': ['#C66043','#E7AA48','#AB5748'], 'raksha-bandhan': ['#CB6581','#E8B55D','#A878B1'],
    janmashtami: ['#4A9D9D','#658BC5','#D8B254'], eid: ['#4C987B','#D5AD55','#74AB9B'],
    'maha-shivratri': ['#7489BC','#A6B8D9','#8879B5'], lohri: ['#D86A35','#E8A342','#C78D47'],
    ugadi: ['#7A9F45','#D9B34B','#B5C86A'], 'gudi-padwa': ['#D3892E','#E3B74B','#B66C3E'],
    vishu: ['#D6A52D','#E9C451','#92A84D'], 'buddha-purnima': ['#C99A58','#E1BE7B','#C3A0A0'],
    'guru-nanak-jayanti': ['#D0A340','#E7C46F','#B28C50'], christmas: ['#6D9B83','#C76663','#D8B665'],
    'new-year': ['#7889C8','#D5AC60','#A38ACB'], 'independence-day': ['#E19348','#D8B46B','#6B9C68'],
    'republic-day': ['#E19348','#536DA8','#6B9C68']
  };
  const key = home.dataset.season;
  const hex = v => [1,3,5].map(i => parseInt(v.slice(i,i+2),16));
  const original = (editions[key] || editions.diwali).map(hex);
  const modes = [original, ['#D95B94','#F0A180','#A678C5'].map(hex), ['#826BC5','#A89BE7','#719CCB'].map(hex)];
  let colors = original.map(c => [...c]), target = original;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let w=0,h=0,t=0,last=0,drawAt=0,frame=0;
  const rand = n => { const v=Math.sin(n*127.1+311.7)*43758.5453; return v-Math.floor(v); };
  const color = (i,a=1) => 'rgba('+colors[i%3].map(n=>n|0).join(',')+','+a+')';
  const tau = Math.PI*2;
  const sin = Math.sin, cos = Math.cos;
  function circle(x,y,r,fill) {
    ctx.beginPath(); ctx.arc(x,y,Math.max(.01,r),0,tau);
    if(fill) ctx.fill(); else ctx.stroke();
  }
  function line(points) {
    ctx.beginPath(); ctx.moveTo(...points[0]);
    for(const p of points.slice(1)) ctx.lineTo(...p);
    ctx.stroke();
  }
  function star(x,y,r,n=4) {
    ctx.beginPath();
    for(let i=0;i<n*2;i++) {
      const a=i*Math.PI/n-Math.PI/2, d=i%2?r*.26:r;
      if(i) ctx.lineTo(x+cos(a)*d,y+sin(a)*d); else ctx.moveTo(x+cos(a)*d,y+sin(a)*d);
    }
    ctx.closePath(); ctx.fill();
  }
  function petal(r) {
    ctx.beginPath(); ctx.moveTo(0,-r);
    ctx.bezierCurveTo(r*.9,-r*.3,r*.7,r*.6,0,r);
    ctx.bezierCurveTo(-r*.7,r*.6,-r*.9,-r*.3,0,-r); ctx.fill();
  }
  function flower(x,y,r,angle,n=12) {
    ctx.save(); ctx.translate(x,y); ctx.rotate(angle);
    for(let i=0;i<n;i++) {
      ctx.save(); ctx.rotate(i*tau/n); ctx.translate(0,-r*.58);
      ctx.fillStyle=color(i%3); petal(r*.36); ctx.restore();
    }
    ctx.fillStyle=color(1); circle(0,0,r*.22,true); ctx.restore();
  }
  function lamp(x,y,s,phase) {
    ctx.save(); ctx.translate(x,y); ctx.scale(s,s);
    ctx.fillStyle=color(2); ctx.beginPath(); ctx.moveTo(-15,0);
    ctx.quadraticCurveTo(0,24,15,0); ctx.closePath(); ctx.fill();
    ctx.fillStyle=color(1); ctx.beginPath(); ctx.moveTo(0,0);
    ctx.quadraticCurveTo(-9,-9,0,-20-sin(phase)*3);
    ctx.quadraticCurveTo(10,-7,0,0); ctx.fill(); ctx.restore();
  }
  function ribbon(x,y,length,amp,phase,ink,thick=5) {
    ctx.strokeStyle=color(ink); ctx.lineWidth=thick; ctx.lineCap='round';
    ctx.beginPath();
    for(let i=0;i<=40;i++) {
      const u=i/40, px=x+u*length, py=y+sin(u*5+phase)*amp;
      if(i) ctx.lineTo(px,py); else ctx.moveTo(px,py);
    } ctx.stroke();
  }
  // Drawings use a local coordinate system centered on each scene.
  const scenes = {
    diwali(p) {
      for(let i=0;i<3;i++) lamp((i-1)*26,20, .75 + .1*sin(p+i),p+i);
      ctx.fillStyle=color(1);
      for(let i=0;i<14;i++) {
        const u=(p*.11+rand(i+10))%1;
        circle(sin(p*.5+i)*28+(i%3-1)*24, 18-u*85, (1-u)*2.4,true);
      }
    },
    holi(p) {
      for(let i=0;i<4;i++) {
        const a=p*.23+i*tau/4, x=cos(a)*22, y=sin(a*1.2)*18;
        ctx.save(); ctx.translate(x,y); ctx.rotate(a+p*.3); ctx.fillStyle=color(i);
        for(let j=0;j<7;j++) {ctx.save();ctx.rotate(j*tau/7);ctx.translate(0,12+sin(p+j)*3);petal(4);ctx.restore();}
        ctx.restore();
      }
    },
    navratri(p) {
      flower(0,0,30,p*.2,16);
      ctx.save(); ctx.rotate(sin(p*1.4)*.22);
      ctx.strokeStyle=color(1);ctx.lineWidth=5;
      line([[-38,-29],[38,29]]);line([[-38,29],[38,-29]]);
      ctx.restore();
    },
    dussehra(p) {
      ctx.strokeStyle=color(1);ctx.lineWidth=3;
      ctx.beginPath();ctx.moveTo(-20,-35);ctx.quadraticCurveTo(34,0,-20,35);ctx.stroke();
      line([[-20,-35],[-20,35]]);
      const x=-38+((p*.18)%1)*75;
      ctx.strokeStyle=color(0);line([[x-22,0],[x+8,0]]);
      ctx.fillStyle=color(2);star(x+10,0,5,4);
    },
    'ganesh-chaturthi'(p) {
      ctx.save();ctx.translate(0,13);
      for(let i=-3;i<=3;i++) {
        ctx.save();ctx.rotate(i*(.26+.07*sin(p*.7)));ctx.translate(0,-13);
        ctx.fillStyle=color((i+3)%3);petal(15);ctx.restore();
      } ctx.restore();
    },
    onam(p) {
      flower(-13,-11,22,p*.16,12);
      ctx.save();ctx.translate(sin(p*.55)*8,18);
      ctx.fillStyle=color(2);ctx.beginPath();ctx.moveTo(-34,-3);
      ctx.quadraticCurveTo(0,23,34,-3);ctx.closePath();ctx.fill();ctx.restore();
      ctx.lineWidth=1.6;ribbon(-37,31,74,3,p,1,1.6);
    },
    pongal(p) {
      ctx.fillStyle=color(2);ctx.beginPath();ctx.ellipse(0,15,20,16,0,0,tau);ctx.fill();
      ctx.fillStyle=color(1);ctx.fillRect(-14,-1,28,5);
      ctx.strokeStyle=color(0);ctx.lineWidth=2;
      for(let i=-1;i<=1;i++) {
        ctx.beginPath();ctx.moveTo(i*9,-5);
        ctx.bezierCurveTo(i*9+sin(p+i)*9,-15,i*9-8,-24,i*9+sin(p*.8+i)*8,-39);
        ctx.stroke();
      }
    },
    'makar-sankranti'(p) {
      ctx.save();ctx.rotate(sin(p*.8)*.3);
      ctx.fillStyle=color(0);ctx.beginPath();ctx.moveTo(0,-27);ctx.lineTo(18,-5);
      ctx.lineTo(0,19);ctx.lineTo(-18,-5);ctx.closePath();ctx.fill();
      ctx.strokeStyle=color(1);ctx.lineWidth=1.5;line([[0,-27],[0,19]]);line([[-18,-5],[18,-5]]);
      ctx.beginPath();ctx.moveTo(0,19);ctx.bezierCurveTo(20,28,-16,32,4,44);ctx.stroke();ctx.restore();
    },
    baisakhi(p) {
      ctx.strokeStyle=color(1);ctx.lineWidth=2;
      for(let stem=-2;stem<=2;stem++) {
        ctx.save();ctx.rotate(stem*.18+sin(p*.8+stem*.2)*.09);
        line([[0,35],[0,-28]]);
        ctx.fillStyle=color((stem+3)%3);
        for(let j=0;j<4;j++) {
          ctx.save();ctx.translate(-4,-25+j*8);ctx.rotate(-.6);petal(4);ctx.restore();
          ctx.save();ctx.translate(4,-25+j*8);ctx.rotate(.6);petal(4);ctx.restore();
        } ctx.restore();
      }
    },
    bihu(p) {
      const beat=1+sin(p*3)*.045;
      ctx.save();ctx.scale(beat,beat);ctx.fillStyle=color(2);ctx.fillRect(-26,-13,52,26);
      ctx.strokeStyle=color(1);ctx.lineWidth=2;
      for(let i=0;i<6;i++) line([[-25+i*8,-13],[-21+i*8,13]]);
      ctx.restore();ctx.lineWidth=2;ribbon(-32,23,64,7,p*2,0,2);
    },
    'durga-puja'(p) {
      ctx.strokeStyle=color(1);ctx.lineWidth=2.5;
      ctx.beginPath();ctx.moveTo(-26,29);ctx.lineTo(-26,-5);
      ctx.quadraticCurveTo(-26,-24,0,-36);ctx.quadraticCurveTo(26,-24,26,-5);ctx.lineTo(26,29);ctx.stroke();
      for(let i=-2;i<=2;i++) lamp(i*11,25,.43,p+i);
    },
    'raksha-bandhan'(p) {
      ctx.strokeStyle=color(0);ctx.lineWidth=2.5;
      ribbon(-40,0,80,5,p*.7,0,2.5);flower(0,0,19,sin(p*.5)*.12,10);
    },
    janmashtami(p) {
      ctx.save();ctx.rotate(-.3+sin(p*.6)*.08);
      ctx.fillStyle=color(1);ctx.fillRect(-35,-4,70,8);
      ctx.fillStyle=color(2);for(let i=0;i<5;i++) circle(-18+i*9,0,1.6,true);
      ctx.restore();ctx.fillStyle=color(0);ctx.save();ctx.translate(21,-16);ctx.rotate(.5+sin(p)*.15);
      petal(14);ctx.fillStyle=color(2);circle(0,-3,5,true);ctx.restore();
    },
    eid(p) {
      ctx.fillStyle=color(1);ctx.beginPath();ctx.arc(-9,-7,20,.35,Math.PI*1.7);
      ctx.quadraticCurveTo(-10,-3,9,0);ctx.closePath();ctx.fill();
      ctx.strokeStyle=color(0);ctx.lineWidth=1.5;line([[20,-36],[20,-5]]);
      ctx.save();ctx.translate(20,-3);ctx.rotate(sin(p*.8)*.12);ctx.fillStyle=color(1);
      ctx.fillRect(-6,0,12,15);ctx.restore();
    },
    'maha-shivratri'(p) {
      ctx.strokeStyle=color(1);ctx.lineWidth=2;
      for(let i=0;i<3;i++) {
        const r=8+((p*4+i*10)%32);circle(0,18,r,false);
      }
      ctx.strokeStyle=color(0);line([[0,19],[0,-29]]);
      ctx.beginPath();ctx.moveTo(-15,-29);ctx.quadraticCurveTo(-15,-12,0,-13);
      ctx.quadraticCurveTo(15,-12,15,-29);ctx.stroke();
    },
    lohri(p) {
      for(let i=0;i<3;i++) {
        ctx.fillStyle=color(i);ctx.beginPath();const x=(i-1)*9;
        ctx.moveTo(x,23);ctx.quadraticCurveTo(x-14,5,x+sin(p*2+i)*7,-23-i*4);
        ctx.quadraticCurveTo(x+15,7,x,23);ctx.fill();
      }
      ctx.fillStyle=color(1);
      for(let i=0;i<9;i++) {const u=(p*.16+rand(i+40))%1;circle(sin(p+i)*18,14-u*59,(1-u)*2,true);}
    },
    ugadi(p) {
      ctx.strokeStyle=color(0);ctx.lineWidth=2;line([[0,33],[sin(p*.6)*4,-33]]);
      ctx.fillStyle=color(2);
      for(let i=0;i<5;i++) for(const side of [-1,1]) {
        ctx.save();ctx.translate(side*8+sin(p*.6)*2,23-i*11);
        ctx.rotate(side*(.75+sin(p+i)*.08));petal(8);ctx.restore();
      }
    },
    'gudi-padwa'(p) {
      ctx.strokeStyle=color(1);ctx.lineWidth=3;line([[0,36],[0,-34]]);
      ctx.fillStyle=color(0);ctx.beginPath();ctx.moveTo(2,-27);
      for(let i=0;i<=20;i++) {const u=i/20;ctx.lineTo(2+u*31,-27+sin(u*5-p)*5);}
      for(let i=20;i>=0;i--) {const u=i/20;ctx.lineTo(2+u*31,-2+sin(u*5-p)*5);}
      ctx.closePath();ctx.fill();ctx.fillStyle=color(1);circle(0,-34,5,true);
    },
    vishu(p) {
      ctx.strokeStyle=color(2);ctx.lineWidth=1.5;line([[0,-38],[0,30]]);
      for(let i=0;i<6;i++) {
        ctx.save();ctx.translate(sin(p*.7+i)*3,-23+i*10);
        flower(0,0,6,p*.2+i,5);ctx.restore();
      }
    },
    'buddha-purnima'(p) {
      ctx.strokeStyle=color(1);ctx.lineWidth=1;
      for(let i=0;i<3;i++) circle(0,13,12+((p*2+i*8)%24),false);
      for(let i=-3;i<=3;i++) {
        ctx.save();ctx.translate(0,12);ctx.rotate(i*(.22+sin(p*.45)*.035));
        ctx.translate(0,-13);ctx.fillStyle=color((i+3)%3);petal(10);ctx.restore();
      }
    },
    'guru-nanak-jayanti'(p) {
      ctx.strokeStyle=color(1);ctx.lineWidth=1;
      for(let i=0;i<24;i++) {
        const a=i*tau/24+p*.025;line([[cos(a)*20,sin(a)*20],[cos(a)*(28+sin(p)*2),sin(a)*(28+sin(p)*2)]]);
      }
      lamp(0,7,1,p);
    },
    christmas(p) {
      ctx.fillStyle=color(1);
      for(let i=0;i<10;i++) {
        const y=((rand(i+60)*70+p*(1+i%3)*3)%70)-35;
        ctx.save();ctx.translate(sin(p*.6+i)*5+(rand(i+80)-.5)*65,y);ctx.rotate(p*.15+i);
        for(let j=0;j<3;j++){ctx.rotate(Math.PI/3);ctx.strokeStyle=color(i%3);line([[-3,0],[3,0]]);}
        ctx.restore();
      }
    },
    'new-year'(p) {
      for(let k=0;k<2;k++) {
        const u=(p*.22+k*.5)%1, r=3+u*32;
        ctx.save();ctx.globalAlpha*=Math.sin(u*Math.PI);ctx.strokeStyle=color(k);
        const x=k?17:-13,y=k?-17:0;
        for(let j=0;j<18;j++) {
          const a=j*tau/18;line([[x+cos(a)*r*.45,y+sin(a)*r*.45],[x+cos(a)*r,y+sin(a)*r]]);
        } ctx.restore();
      }
    },
    'independence-day'(p) {
      for(let i=0;i<3;i++) ribbon(-38,(i-1)*10,76,5,p+i*.1,i,7);
    },
    'republic-day'(p) {
      ctx.save();ctx.rotate(p*.12);ctx.strokeStyle=color(1);ctx.lineWidth=1.7;
      circle(0,0,26,false);circle(0,0,5,false);
      for(let i=0;i<24;i++) {const a=i*tau/24;line([[cos(a)*5,sin(a)*5],[cos(a)*25,sin(a)*25]]);}
      ctx.restore();
      ribbon(-35,32,70,3,p,0,3);
    }
  };
  // Scene-specific movement paths keep the editions distinct even at a glance.
  const paths = {
    diwali: p => [sin(p*.35)*3, -Math.abs(sin(p*.7))*5, 0],
    holi: p => [sin(p*.5)*13, cos(p*.4)*9, sin(p*.3)*.2],
    navratri: p => [cos(p*.8)*8, sin(p*.8)*8, sin(p*.8)*.18],
    dussehra: p => [sin(p*.55)*10, 0, 0],
    'ganesh-chaturthi': p => [0, -sin(p*.35)*4, 0],
    onam: p => [sin(p*.45)*12, sin(p*.9)*3, sin(p*.9)*.06],
    pongal: p => [0, -Math.abs(sin(p*.6))*6, 0],
    'makar-sankranti': p => [sin(p*.65)*10, cos(p*.48)*7, sin(p*.65)*.16],
    baisakhi: p => [sin(p*.8)*5, 0, sin(p*.8)*.12],
    bihu: p => [0, Math.abs(sin(p*1.5))*4, sin(p*1.5)*.08],
    'durga-puja': p => [0, sin(p*.3)*3, 0],
    'raksha-bandhan': p => [sin(p*.4)*4, 0, sin(p*.4)*.1],
    janmashtami: p => [0, sin(p*.7)*6, sin(p*.7)*.1],
    eid: p => [0, sin(p*.35)*4, sin(p*.5)*.06],
    'maha-shivratri': () => [0, 0, 0],
    lohri: p => [sin(p*1.2)*2, -Math.abs(sin(p*1.4))*4, 0],
    ugadi: p => [sin(p*.6)*5, 0, sin(p*.6)*.12],
    'gudi-padwa': p => [0, 0, sin(p*.55)*.07],
    vishu: p => [sin(p*.5)*4, 0, sin(p*.5)*.1],
    'buddha-purnima': () => [0, 0, 0],
    'guru-nanak-jayanti': p => [0, -sin(p*.3)*2, 0],
    christmas: p => [sin(p*.5)*7, (p*2)%18, 0],
    'new-year': () => [0, 0, 0],
    'independence-day': p => [sin(p*.5)*3, sin(p*.6)*3, 0],
    'republic-day': () => [0, 0, 0]
  };
  const motion = paths[key] || paths.diwali;
  const scene = scenes[key] || scenes.diwali;
  const anchors=Array.from({length:14},(_,i)=>({
    x: i%2 ? .96-rand(i+1)*.15 : .04+rand(i+1)*.15,
    y: rand(i+20), phase: rand(i+40)*tau, size: .65+rand(i+60)*.65
  }));
  function draw(time) {
    if(!w||!h) return;
    ctx.clearRect(0,0,w,h);
    const count=w<650?6:anchors.length;
    for(let i=0;i<count;i++) {
      const a=anchors[i], x=a.x*w+sin(time*.22+a.phase)*12;
      const y=((a.y*h+sin(time*.18+a.phase)*h*.08+h)%h);
      const scale=Math.min(w<650?1.1:2.1,Math.max(.65,w/750))*a.size;
      const [dx,dy,angle]=motion(time+a.phase);
      ctx.save();ctx.translate(x+dx,y+dy);ctx.rotate(angle);ctx.scale(scale,scale);
      ctx.globalAlpha=(w<650?.18:.34)*(.82+.18*sin(time*.7+a.phase));
      ctx.lineWidth=1.5;ctx.strokeStyle=color(0);ctx.fillStyle=color(0);
      scene(time+a.phase);ctx.restore();
    }
  }
  function resize() {
    const r=canvas.getBoundingClientRect(), d=Math.min(devicePixelRatio||1,1.5);
    w=Math.max(1,r.width);h=Math.max(1,r.height);
    canvas.width=Math.round(w*d);canvas.height=Math.round(h*d);
    ctx.setTransform(d,0,0,d,0,0);draw(t);
  }
  const paused=()=>reduced.matches||home.classList.contains('is-motion-paused')||document.hidden;
  function tick(now) {
    frame=0;if(paused()){last=0;return;}
    if(!last)last=now;
    t+=Math.min((now-last)/1000,.05);last=now;
    if(now-drawAt>=33) {
      for(let i=0;i<3;i++)for(let j=0;j<3;j++)colors[i][j]+=(target[i][j]-colors[i][j])*.09;
      draw(t);drawAt=now;
    }
    frame=requestAnimationFrame(tick);
  }
  function sync() {
    target=modes[home.dataset.lightMode==='rose'?1:home.dataset.lightMode==='violet'?2:0];
    if(paused()) {
      if(frame)cancelAnimationFrame(frame);
      frame=0;last=0;colors=target.map(c=>[...c]);draw(t);
    } else if(!frame) frame=requestAnimationFrame(tick);
  }
  new MutationObserver(sync).observe(home,{attributes:true,attributeFilter:['class','data-light-mode']});
  reduced.addEventListener('change',sync);
  document.addEventListener('visibilitychange',sync);
  if('ResizeObserver' in window)new ResizeObserver(resize).observe(canvas);
  else window.addEventListener('resize',resize);
  resize();sync();
})();
