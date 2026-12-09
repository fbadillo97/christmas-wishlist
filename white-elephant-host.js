(() => {
  'use strict';
  const el = id => document.getElementById(id);
  const game = new URLSearchParams(location.search).get('game');
  const sessionKey = 'badillo-session';
  let config, snapshot, verifiedToken, generation = 0, writing = false, polling = false;
  let feedback = '';
  const session = () => JSON.parse(localStorage.getItem(sessionKey) || 'null');
  const stale = () => new Error('Session changed. Reconnecting…');

  const preview=el('photo-preview');
  let pendingPhoto;
  let previewWork=Promise.resolve();

  function jpegBase64(blob){
    return new Promise((resolve,reject)=>{
      const reader=new FileReader();
      reader.onload=()=>resolve(reader.result.slice(reader.result.indexOf(',')+1));
      reader.onerror=()=>reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  function showThumbnail(parent,blob,title){
    const image=new Image();
    image.className='host-photo-thumb';
    image.alt=title;
    const url=URL.createObjectURL(blob);
    image.onload=image.onerror=()=>URL.revokeObjectURL(url);
    image.src=url;
    parent.append(image);
  }

  function previewPhoto(input,title,accept,save){
    const file=input.files[0];
    input.value='';
    if(!file)return;
    const selection={save,centerX:.5,centerY:.5};
    el('crop-editor').inert=false;el('crop-shape').disabled=false;
    el('crop-shape').value='0';
    el('crop-zoom').value='1';
    pendingPhoto=selection;
    preview.returnValue='';
    el('photo-heading').textContent='Photo for '+title;
    el('preview-status').textContent='Preparing preview…';
    el('accept-photo').textContent=accept;
    el('accept-photo').disabled=true;
    preview.showModal();
    previewWork=previewWork.then(()=>{
      if(selection===pendingPhoto)return giftPhotos.compress(file);
    }).then(blob=>{
      if(selection!==pendingPhoto || !preview.open)return;
      selection.blob=blob;
      selection.url=URL.createObjectURL(blob);
      const image=el('preview-image');
      image.onload=()=>{
        if(selection!==pendingPhoto || !preview.open)return;
        image.hidden=false;
        el('crop-choice').hidden=false;
        el('preview-status').textContent='Full preview · '+image.naturalWidth+' × '+image.naturalHeight+' · '+Math.ceil(blob.size/1024)+' KiB';
        el('accept-photo').disabled=false;
      };
      image.src=selection.url;
    }).catch(()=>{
      if(selection===pendingPhoto)el('preview-status').textContent='Could not preview this image. Choose a different photo.';
    });
  }

  function finishPreview(accepted){
    if(!preview.open)return;
    preview.close();
    const selection=pendingPhoto;
    pendingPhoto=null;
    const image=el('preview-image');
    image.onload=null;
    image.hidden=true;
    image.removeAttribute('src');
    el('crop-choice').hidden=true;
    el('crop-editor').hidden=true;
    frame.width=1;
    drag=null;
    if(selection?.url)URL.revokeObjectURL(selection.url);
    if(accepted && selection?.blob)selection.save(selection.blob);
  }
  const frame=el('crop-frame');
  let drag=null;

  function cropBounds(width,height){
    const ratio=Number(el('crop-shape').value);
    const w=Math.min(width,height*ratio)/Number(el('crop-zoom').value);
    const h=w/ratio;
    const x=Math.max(0,Math.min(width-w,pendingPhoto.centerX*width-w/2));
    const y=Math.max(0,Math.min(height-h,pendingPhoto.centerY*height-h/2));
    return {x,y,w,h};
  }

  function drawCrop(){
    const image=el('preview-image');
    const cropping=el('crop-shape').value!=='0';
    image.hidden=cropping;
    el('crop-editor').hidden=!cropping;
    if(!cropping)return;
    const width=image.naturalWidth,height=image.naturalHeight;
    const {x,y,w,h}=cropBounds(width,height);
    pendingPhoto.centerX=(x+w/2)/width;
    pendingPhoto.centerY=(y+h/2)/height;
    const scale=640/Math.max(w,h);
    frame.width=Math.max(1,Math.round(w*scale));
    frame.height=Math.max(1,Math.round(h*scale));
    frame.getContext('2d').drawImage(image,x,y,w,h,0,0,frame.width,frame.height);
  }

  function panCrop(dx,dy){
    const image=el('preview-image');
    const {w,h}=cropBounds(image.naturalWidth,image.naturalHeight);
    pendingPhoto.centerX-=dx*w/image.naturalWidth;
    pendingPhoto.centerY-=dy*h/image.naturalHeight;
    drawCrop();
  }

  el('crop-shape').onchange=drawCrop;
  el('crop-zoom').oninput=drawCrop;
  frame.onpointerdown=event=>{
    if(!event.isPrimary || event.button!==0)return;
    frame.setPointerCapture(event.pointerId);
    drag={id:event.pointerId,x:event.clientX,y:event.clientY};
  };
  frame.onpointermove=event=>{
    if(drag?.id!==event.pointerId)return;
    const box=frame.getBoundingClientRect();
    panCrop((event.clientX-drag.x)/box.width,(event.clientY-drag.y)/box.height);
    drag.x=event.clientX;drag.y=event.clientY;
  };
  frame.onlostpointercapture=()=>{drag=null;};
  frame.onkeydown=event=>{
    const step={ArrowLeft:[-.04,0],ArrowRight:[.04,0],ArrowUp:[0,-.04],ArrowDown:[0,.04]}[event.key];
    if(step){event.preventDefault();panCrop(...step);}
  };

  preview.querySelector('form').onsubmit=async event=>{
    event.preventDefault();
    if(event.submitter?.value!=='accept'){finishPreview(false);return;}
    if(el('crop-shape').value==='0'){finishPreview(true);return;}
    const selection=pendingPhoto;
    if(!selection || el('accept-photo').disabled)return;
    el('accept-photo').disabled=true;
    el('crop-editor').inert=true;el('crop-shape').disabled=true;
    const canvas=document.createElement('canvas');
    try{
      const source=el('preview-image');
      const {x,y,w,h}=cropBounds(source.naturalWidth,source.naturalHeight);
      const scale=Math.min(1,1024/Math.max(w,h));
      canvas.width=Math.max(1,Math.round(w*scale));
      canvas.height=Math.max(1,Math.round(h*scale));
      canvas.getContext('2d').drawImage(source,x,y,w,h,0,0,canvas.width,canvas.height);
      const cropped=await giftPhotos.encode(canvas);
      if(selection!==pendingPhoto)return;
      selection.blob=cropped;
      finishPreview(true);
    }catch{
      if(selection===pendingPhoto){
        el('preview-status').textContent='Could not save this crop. Try again or select Full photo.';
        el('accept-photo').disabled=false;
      }
    }finally{
      canvas.width=canvas.height=1;
      if(!pendingPhoto || selection===pendingPhoto){
        el('crop-editor').inert=false;el('crop-shape').disabled=false;
      }
    }
  };
  preview.oncancel=event=>{event.preventDefault();finishPreview(false);};

  function clear(message) {
    finishPreview(false);
    setupPhotos.clear();
    el('guests').value='';el('draft-status').textContent='';
    draftRevision=null;
    el('setup-list').replaceChildren();
    el('setup-name').value='';
    el('saved-setups').open=false;
    el('template-status').textContent='';
    el('load-template').disabled=true;
    el('setup-photos').replaceChildren();
    snapshot = null;
    el('recent').hidden=true;el('recent-list').replaceChildren();el('retry-photos').replaceChildren();el('copy-tv').hidden=true;
    el('resume').hidden=true;
    el('resume-list').replaceChildren();
    el('return-setup').hidden = true;
    el('setup').hidden=true;
    el('choices').replaceChildren();el('recipients').replaceChildren();el('portraits').replaceChildren();
    el('names').value='';
    el('photo-status').textContent='';
    el('tv-link').removeAttribute('href');
    el('tv-link').hidden = true;
    el('tv-message').textContent = '';
    el('console').hidden = true;
    el('controls').disabled = true;
    for (const id of ['turn','player','instruction','gifts','moves','pending','title']) {
      if (id === 'title') el(id).value = '';
      else el(id).replaceChildren();
    }
    el('status').textContent = message;
  }

  async function request(path, token, body) {
    const response = await fetch(config.supabaseUrl + path, {
      method: body ? 'POST' : 'GET', cache: 'no-store', signal: AbortSignal.timeout(10000),
      headers: {apikey: config.publishableKey, 'Content-Type':'application/json',
        ...(token ? {Authorization:'Bearer ' + token} : {})},
      ...(body ? {body: JSON.stringify(body)} : {})
    });
    const data = await response.json().catch(()=>({}));
    if (!response.ok) {
      const error = new Error(response.status === 401 ? 'Sign in again from the family page.' :
        response.status === 403 ? 'This account does not have host access.' :
        data.message || 'Could not load the game.');
      error.code = data.code;
      throw error;
    }
    return data;
  }

  async function getToken() {
    const current = session();
    if (!current?.access_token) throw new Error('Sign in on the family page, then reopen your game link.');
    if (current.expires_at > Date.now()/1000 + 30) return current.access_token;
    const refresh = async () => {
      const original = session();
      if (!original) throw stale();
      if (original.expires_at > Date.now()/1000 + 30) return original.access_token;
      const next = await request('/auth/v1/token?grant_type=refresh_token', null, {refresh_token: original.refresh_token});
      if (session()?.refresh_token !== original.refresh_token) throw stale();
      localStorage.setItem(sessionKey, JSON.stringify({...next, expires_at: Date.now()/1000 + next.expires_in}));
      return next.access_token;
    };
    return navigator.locks ? navigator.locks.request('white-elephant-session', refresh) : refresh();
  }

  function render(s) {
    const state = s.state, gifts = state.gifts, phase = state.phase;
    if (phase === 'cancelled') {
      clear('Game cancelled.');
      el('return-setup').hidden = false;
      return;
    }
    el('ceremony-controls').hidden = phase !== 'done';
    el('cancel-game').hidden = phase === 'done';
    el('return-setup').hidden = phase !== 'done';
    const name = n => s.revealed[n - 1];
    const actor = name(state.active);
    if (!snapshot || snapshot.state.turn !== state.turn || snapshot.state.active !== state.active || snapshot.state.phase !== phase) el('title').value = '';
    snapshot = s;
    el('console').hidden = false;
    el('turn').textContent = phase === 'regular' ? 'Turn ' + state.turn + ' of ' + s.player_count :
      phase === 'done' ? 'Final gifts' : 'Final exchange';
    el('player').textContent = actor || 'Game complete';
    el('instruction').textContent = s.paused ? 'Game paused' : phase === 'replacement' ?
      'Take the available gift or steal an eligible gift.' : phase === 'final' ?
      'Keep your gift or start the final exchange.' : phase === 'done' ?
      'Everyone has a gift.' : 'Open a wrapped gift or steal an eligible gift.';
    const previousImages=new Map([...el('console').querySelectorAll('img[data-photo]')]
      .map(image=>[image.dataset.photo,image]));
    function showGamePhoto(parent,item){
      const image=previousImages.get(item.photo);
      if(image && !image.dataset.failed){
        image.alt=item.title;parent.append(image);
      }else giftPhotos.show(parent,item,config,game,verifiedToken);
    }
    el('portraits').replaceChildren();
    for(const person of (el('game-portraits').open ? s.portraits : []) || []){
      const row=document.createElement('div'),label=document.createElement('label'),input=document.createElement('input');
      label.textContent=person.title;input.type='file';input.accept='image/*';
      input.setAttribute('aria-label','Portrait for '+person.title);
      input.onchange=()=>{previewPhoto(input,person.title,'Save photo',blob=>upload(person,blob));};
      label.append(input);row.append(label);showGamePhoto(row,person);
      el('portraits').append(row);
    }
    el('gifts').replaceChildren();
    el('moves').replaceChildren();
    const canPropose = !s.paused && !s.pending;
    const addMove = (label, type, target) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'control-button';
      button.textContent = label;
      button.onclick = () => write('propose',type,target);
      el('moves').append(button);
    };
    const latestKey=Object.keys(gifts).at(-1);
    el('latest-tools').hidden=!latestKey || phase==='done' || !!s.pending;
    const ownLocked = phase === 'final' && Object.values(gifts).some(g => g.owner === 1 && g.steals >= 3);
    for (const [key,g] of Object.entries(gifts)) {
      const card = document.createElement('div');
      card.className = 'gift-card';
      card.textContent = g.title + ' · ' + (name(g.owner) || 'Available') + ' · ' +
        (g.steals >= 3 ? 'Locked' : g.steals + '/3 steals');
      const rename=document.createElement('button');
      rename.type='button';
      rename.className='text-button';
      rename.textContent='Rename gift';
      rename.setAttribute('aria-label','Rename '+g.title);
      rename.onclick=()=>{
        const next=window.prompt('Gift name (up to 160 characters)',g.title)?.trim();
        if(next===undefined || next===g.title)return;
        if(!next || Array.from(next).length>160){
          el('status').textContent='Enter a gift name of 1 to 160 characters.';
          return;
        }
        void write('rename_gift',key,next);
      };
      card.append(rename);
      if(key===latestKey){
        el('latest-title').textContent='Latest gift · '+g.title;
        el('latest-rename').onclick=()=>rename.click();
      }
      showGamePhoto(card,g);
      for(const camera of [true,false]){
        const label=document.createElement('label'), input=document.createElement('input');
        input.type='file'; input.accept='image/*';
        if(camera){
          input.setAttribute('capture','environment');
          if(key===latestKey){
            el('latest-camera').textContent=g.photo?'Retake photo':'Take photo';
            el('latest-camera').onclick=()=>input.click();
          }
        }
        label.textContent=camera?(g.photo?'Retake photo':'Take photo'):(g.photo?'Replace photo':'Choose photo');
        input.setAttribute('aria-label',label.textContent+' for '+g.title);
        input.onchange=()=>{previewPhoto(input,g.title,'Save photo',blob=>upload(g,blob));};
        label.append(input);card.append(label);
      }
      el('gifts').prepend(card);
      if (!canPropose || phase === 'done') continue;
      if (phase === 'replacement' && g.owner === null) addMove('Take ' + g.title,'take',key);
      else if (g.owner && g.owner !== state.active && g.steals < 3 && key !== state.blocked && !ownLocked)
        addMove('Player Chose to Steal ' + g.title,'steal',key);
    }
    if (canPropose && phase === 'final') addMove('Keep current gift','keep',null);
    el('open-group').hidden = !canPropose || phase !== 'regular';
    el('pending-group').hidden = !s.pending;
    if (s.pending) {
      const {type,target} = s.pending;
      let message, confirmation;
      if (type === 'open') {
        message = 'Waiting to confirm new gift selection.';
        confirmation = 'Confirm New Gift';
      } else if (type === 'steal') {
        message = 'Waiting to confirm that the player stole ' + gifts[target].title + '.';
        confirmation = 'Confirm Steal';
      } else {
        const detail = type === 'keep' ? 'keep their gift' : type + ' ' + gifts[target].title;
        message = 'Pending: ' + actor + ' to ' + detail;
        confirmation = 'Confirm move';
      }
      el('pending').textContent = message;
      el('confirm').textContent = confirmation;
    }
    el('confirm').disabled = s.paused;
    el('pause').textContent = s.paused ? 'Resume game' : 'Pause game';
    el('pause').hidden = phase === 'done';
    el('undo').disabled = !!s.pending || !Object.keys(gifts).length;
    el('controls').disabled = writing;
  }

  el('game-portraits').ontoggle=()=>{
    if(snapshot)render(snapshot);
  };

  async function sendPhoto(game,g,blob,auth){
      const photo=crypto.randomUUID();
      if(session()?.access_token!==auth)throw stale();
      const result=await fetch(config.supabaseUrl+'/storage/v1/object/we-gift-photos/'+game+'/'+g.id+'/'+photo+'.jpg',{
        method:'POST',headers:{apikey:config.publishableKey,Authorization:'Bearer '+auth,'Content-Type':'image/jpeg'},body:blob,signal:AbortSignal.timeout(30000)});
      if(!result.ok)throw Error('Upload failed. Try again.');
      if(session()?.access_token!==auth)throw stale();
      await request('/rest/v1/rpc/we_attach_photo',auth,{game,gift:g.id,photo,previous:g.photo||null});
  }
  async function upload(g,file){
    const account=session()?.user?.email,version=generation;
    const status=el('photo-status');
    try {
      const auth=await getToken();
      if(!snapshot || version!==generation)return;
      status.textContent='Uploading photo for '+g.title+'…';
      await sendPhoto(game,g,file,auth);
      if(session()?.access_token!==auth)return;
      status.textContent='Photo saved for '+g.title+'.';void read();
    } catch(error){
      if(!snapshot || version!==generation || session()?.user?.email!==account)return;
      status.textContent='Photo for '+g.title+' could not be saved. '+error.message;
      const retry=document.createElement('button');retry.type='button';retry.textContent='Retry photo for '+g.title;
      retry.onclick=()=>{
        retry.remove();
        const current=[...Object.values(snapshot?.state.gifts||{}),...(snapshot?.portraits||[])].find(item=>item.id===g.id);
        if(current)void upload(current,file);
      };
      el('retry-photos').append(retry);
    }
  }

  async function rpc(body, version) {
    const token = await getToken();
    if (version !== generation) throw stale();
    if (verifiedToken !== token) {
      await request('/auth/v1/user',token);
      if (version !== generation || token !== session()?.access_token) throw stale();
      verifiedToken = token;
    }
    const data = await request('/rest/v1/rpc/we_host_action',token,{game,...body});
    if (version !== generation || token !== session()?.access_token) throw stale();
    return data;
  }

  async function read() {
    if (!game || !config || polling || writing || document.hidden) return;
    const version = generation;
    polling = true;
    try {
      const latest = await rpc({expected:null,command:'read'},version);
      if (version !== generation || writing) return;
      if (!snapshot || latest.revision > snapshot.revision || JSON.stringify(latest.state.gifts)!==JSON.stringify(snapshot.state.gifts) || JSON.stringify(latest.portraits)!==JSON.stringify(snapshot.portraits)) render(latest);
      if (latest.state.phase !== 'cancelled') el('status').textContent = feedback || 'Connected';
    } catch (e) {
      if (version === generation && !writing) clear(e.message || 'Disconnected. Reconnecting…');
    } finally { polling = false; }
  }

  async function write(command, move_type = null, target = null) {
    if (!snapshot || writing) return;
    const version = ++generation;
    writing = true;
    el('controls').disabled = true;
    feedback = '';
    try {
      const latest = await rpc({expected:snapshot.revision,command,move_type,target}, version);
      if (version !== generation) return;
      if (command === 'cancel_game') {
        location.replace('./white-elephant-host.html');
        return;
      }
      if(command==='propose'&&move_type==='open')el('title').value='';
      render(latest);
      el('status').textContent = 'Connected';
    } catch (e) {
      if (version !== generation) return;
      feedback = e.code === 'PT409' ? 'Another host acted first. The board has been refreshed.' :
        'Check the current board before trying again. ' + e.message;
      clear('Checking the latest game state…');
    } finally {
      writing = false;
      if (snapshot) el('controls').disabled = false;
      else void read();
    }
  }

  async function pairTV(enable) {
    const version = generation;
    el('pair-tv').disabled = el('revoke-tv').disabled = true;
    try {
      const token = await getToken();
      if (version !== generation) return;
      const pairing = await request('/rest/v1/rpc/we_pair_tv', token, {game, enable});
      if (version !== generation || token !== session()?.access_token) return;
      const link = el('tv-link');
      el('copy-tv').hidden=!pairing;link.hidden = !pairing;
      link.removeAttribute('href');
      if (pairing) link.href = './white-elephant-tv.html#' + new URLSearchParams({game, token:pairing});
      el('tv-message').textContent = pairing ? 'Open or copy this link for the TV.' : 'TV disconnected.';
    } catch (e) {
      if (version === generation) el('tv-message').textContent = e.message;
    } finally {
      el('pair-tv').disabled = el('revoke-tv').disabled = false;
    }
  }
  el('copy-tv').onclick=async()=>{try{await navigator.clipboard.writeText(el('tv-link').href);el('tv-message').textContent='TV link copied.';}catch{el('tv-message').textContent='Use Copy link on Open TV display.';}};
  el('pair-tv').onclick = () => pairTV(true);
  el('revoke-tv').onclick = () => pairTV(false);
  el('open').onclick = () => write('propose','open',el('title').value.trim() || null);
  el('confirm').onclick = () => write('confirm');
  el('cancel-game').onclick = () => {
    if (window.confirm('Cancel this game for everyone and return to setup? This game cannot be resumed.')) {
      void write('cancel_game');
    }
  };
  el('cancel').onclick = () => write('cancel');
  el('pause').onclick = () => write(snapshot.paused ? 'resume' : 'pause');
  for (const command of ['awards_next','awards_skip','awards_replay']) el(command).onclick = () => void write(command);
  el('undo').onclick = () => { if (window.confirm('Undo the last confirmed move?')) void write('undo'); };
  window.addEventListener('storage', event => {
    if (event.key !== sessionKey && event.key !== null) return;
    ++generation;
    verifiedToken = null;
    feedback = '';
    clear('Checking host access…');
    if(!game) location.reload(); else void read();
  });
  document.addEventListener('visibilitychange', read);
  window.addEventListener('online', () => {
    if (game) void read();
    else if (el('setup').hidden) location.reload();
    else el('status').textContent = '';
  });
  window.addEventListener('offline', () => {
    if (!game) {
      el('status').textContent = 'Offline. Reconnect to start the game.';
      return;
    }
    ++generation;
    clear('Offline. Reconnecting…');
  });
  async function start() {
    if (!game) {
      try {
        config=await (await fetch('./config.json',{cache:'no-store'})).json();
        const token=await getToken();
        const access=await request('/rest/v1/rpc/family_app_access',token,{});
        if(token!==session()?.access_token)return;
        el('wishlist-link').hidden=!access.wishlist;
        if(!access.game){clear('White Elephant access is turned off for this account.');return;}
        const games=await request('/rest/v1/rpc/we_active_host_games',token,{});
        if(token!==session()?.access_token)return;
        for(const active of games){
          const row=document.createElement('p'),link=document.createElement('a');
          link.href='?game='+encodeURIComponent(active.id);
          link.textContent='Rejoin game';
          row.append(link,document.createTextNode(' · '+(active.paused?'Paused · ':'')+
            'Turn '+active.turn_no+' of '+active.player_count+' · '+active.player+' · '+active.id.slice(0,6)));
          const remove=document.createElement('button');
          remove.type='button';
          remove.className='remove-game';
          remove.textContent='Delete game';
          remove.onclick=async()=>{
            remove.disabled=true;
            try{
              const auth=await getToken();
              const action=(body)=>request('/rest/v1/rpc/we_host_action',auth,{game:active.id,...body});
              const latest=await action({command:'read',expected:null});
              if(session()?.access_token!==auth)return;
              if(!['done','cancelled'].includes(latest.state.phase)){
                const description='Game '+active.id.slice(0,6)+' · Turn '+latest.state.turn+' of '+latest.player_count;
                if(!window.confirm('Delete '+description+' from active games? This ends the game for all hosts and the TV.'))return;
                await action({command:'cancel_game',expected:latest.revision});
              }
              if(session()?.access_token!==auth)return;
              row.remove();
              el('resume').hidden=!el('resume-list').childElementCount;
              el('status').textContent='Game removed from active games.';
            }catch(e){el('status').textContent=e.code==='PT409'?'Another host changed the game. Review it and try again.':e.message;}
            finally{remove.disabled=false;}
          };
          row.append(remove);
          el('resume-list').append(row);
        }
        el('resume').hidden=!games.length;
        const results=await request('/rest/v1/rpc/we_recent_results',token,{});
        if(token!==session()?.access_token)return;
        for(const result of results){
          const row=document.createElement('p'),link=document.createElement('a');
          link.href='?game='+encodeURIComponent(result.id);link.textContent='View results and replay';
          const description=[result.completed_at && new Date(result.completed_at).toLocaleDateString(),
            result.player_count+' contestants',result.id.slice(0,6)].filter(Boolean).join(' · ');
          const remove=document.createElement('button');
          remove.type='button';
          remove.className='remove-game';
          remove.textContent='Delete game';
          remove.setAttribute('aria-label','Delete completed game '+description);
          remove.onclick=async()=>{
            if(!window.confirm('Delete completed game '+description+'? All hosts will lose access to its results and replay.'))return;
            remove.disabled=true;
            try{
              const auth=await getToken();
              if(token!==auth)return;
              await request('/rest/v1/rpc/we_delete_completed_game',auth,{game:result.id});
              if(session()?.access_token!==auth)return;
              row.remove();
              el('recent').hidden=!el('recent-list').childElementCount;
              el('status').textContent='Completed game deleted.';
            }catch(e){
              if(session()?.access_token===token)el('status').textContent=e.message;
            }finally{remove.disabled=false;}
          };
          row.append(link,' · '+description,remove);
          el('recent-list').append(row);
        }
        el('recent').hidden=!results.length;
        if(access.role==='viewer'){
          el('status').textContent=games.length?'Choose a game to rejoin.':results.length?'Choose a completed game.':'A host can add you as a co-host when starting a game.';
          return;
        }
        const choices=await request('/rest/v1/rpc/we_cohost_choices',token,{});
        if(token!==session()?.access_token)return;
        const recipients=await request('/rest/v1/rpc/we_viewer_choices',token,{});
        if(token!==session()?.access_token)return;
        for(const viewer of recipients){
          let name=viewer.name;
          const add=document.createElement('input');
          add.type='checkbox';add.value=name;add.dataset.account=viewer.id;add.onchange=syncRoster;
          const select=document.createElement('label');select.append(add,document.createTextNode(name));
          const row=document.createElement('div'),label=document.createElement('label'),file=document.createElement('input');
          const use=document.createElement('button');use.type='button';use.textContent='Use saved photo for this game';use.hidden=!viewer.has_photo;
          file.type='file';file.accept='image/*';label.textContent='Account photo';file.setAttribute('aria-label','Save account photo for '+name);
          file.onchange=()=>previewPhoto(file,name,'Save account photo',async jpeg=>{
            try{
              const image=await jpegBase64(jpeg);
              await request('/rest/v1/rpc/we_account_portrait',await getToken(),{id:viewer.id,image,write_photo:true});
              use.hidden=false;el('status').textContent='Account photo saved.';
            }catch(e){el('status').textContent=e.message;}
          });
          use.onclick=async()=>{
            try{
              const auth=await getToken(),encoded=await request('/rest/v1/rpc/we_account_portrait',auth,{id:viewer.id});
              if(!encoded || session()?.access_token!==auth)return;
              add.checked=true;syncRoster();setupPhotos.set(name,new Blob([Uint8Array.from(atob(encoded),c=>c.charCodeAt(0))],{type:'image/jpeg'}));
              el('setup-portraits').open=true;editPortraits();el('status').textContent='Portrait selected for '+name+'.';
            }catch(e){el('status').textContent=e.message;}
          };
          const photos=document.createElement('details'),summary=document.createElement('summary');
          summary.textContent='Account photo';photos.append(summary,file,use);row.append(select,photos);
          if(/^Family member [0-9a-f]{6}$/.test(name)){
            const edit=document.createElement('button');
            edit.type='button';edit.textContent='Add account name';row.insertBefore(edit,photos);
            edit.onclick=async()=>{
              edit.disabled=true;
              try{
                const auth=await getToken();
                const members=await request('/rest/v1/rpc/editor_list_members',auth,{});
                const member=members.find(item=>item.account_id===viewer.id && item.active);
                if(!member || member.first_name?.trim() || member.last_name?.trim())throw Error('Account changed. Refresh the roster.');
                const fields=document.createElement('fieldset'),legend=document.createElement('legend');
                legend.textContent=member.email;fields.append(legend);
                function nameField(title){
                  const label=document.createElement('label'),input=document.createElement('input');
                  input.type='text';input.maxLength=80;label.textContent=title;label.append(input);fields.append(label);return input;
                }
                const first=nameField('First name'),last=nameField('Last name'),save=document.createElement('button');
                save.type='button';save.textContent='Save name';fields.append(save);edit.replaceWith(fields);first.focus();
                save.onclick=async()=>{
                  if(!first.value.trim()){first.focus();el('status').textContent='Enter a first name.';return;}
                  save.disabled=true;
                  const next=[first.value.trim(),last.value.trim()].filter(Boolean).join(' ');
                  try{
                    await request('/rest/v1/rpc/admin_save_account',await getToken(),{p_email:member.email,p_first_name:first.value.trim(),p_last_name:last.value.trim(),p_role:member.role,p_active:member.active,p_revision:member.revision});
                    if(setupPhotos.has(name)){setupPhotos.set(next,setupPhotos.get(name));setupPhotos.delete(name);}
                    name=next;add.value=name;select.lastChild.textContent=name;
                    file.setAttribute('aria-label','Save account photo for '+name);
                    fields.remove();syncRoster();el('status').textContent='Account name saved.';
                  }catch(e){el('status').textContent=e.message;save.disabled=false;}
                };
              }catch(e){el('status').textContent=e.message;edit.disabled=false;}
            };
          }
          el('recipients').append(row);
        }
        for(const person of choices){
          const label=document.createElement('label'), box=document.createElement('input');
          box.type='checkbox'; box.value=person.account;
          label.append(box,document.createTextNode(person.email));el('choices').append(label);
        }
        const saved=await request('/rest/v1/rpc/we_setup_draft',token,{});
        if(token!==session()?.access_token)return;
        if(saved?.draft)restoreSetup(saved);
        el('setup').hidden=false;el('status').textContent='';
      } catch(e){
        if(el('resume').hidden)clear(e.message);
        else el('status').textContent='Choose a game to resume.';
      }
      return;
    }
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(game || '')) {
      clear('Open the host link for your game.');
      return;
    }
    try {
      config = await (await fetch('./config.json',{cache:'no-store'})).json();
      await read();
      setInterval(read,2000);
    } catch { clear('Could not load game settings. Refresh to reconnect.'); }
  }
  const setupPhotos=new Map();
  let draftRevision=null;

  function restoreSetup(saved){
    const {draft,revision}=saved;
    draftRevision=revision;
    setupPhotos.clear();
    for(const box of el('recipients').querySelectorAll('[data-account]')){
      box.checked=draft.members.includes(box.dataset.account);
    }
    for(const box of el('choices').querySelectorAll('input')){
      box.checked=draft.cohosts.includes(box.value);
    }
    el('guests').value=draft.guests;
    for(const photo of draft.photos){
      const bytes=Uint8Array.from(atob(photo.image),c=>c.charCodeAt(0));
      const member=photo.member && [...el('recipients').querySelectorAll('[data-account]')]
        .find(box=>box.dataset.account===photo.member && box.checked);
      if(!photo.member || member)setupPhotos.set(member?.value || photo.name,new Blob([bytes],{type:'image/jpeg'}));
    }
    syncRoster();
    el('draft-status').textContent='Saved setup restored.';
  }

  async function captureSetup(){
    const selected=[...el('recipients').querySelectorAll(':checked')];
    const draft={guests:el('guests').value,members:selected.map(box=>box.dataset.account),
      cohosts:[...el('choices').querySelectorAll(':checked')].map(box=>box.value),photos:[]};
    for(const [name,blob] of setupPhotos){
      const image=await jpegBase64(blob);
      draft.photos.push({name,member:selected.find(box=>box.value===name)?.dataset.account,image});
    }
    return draft;
  }

  async function templateAction(action){
    const form=el('setup'),status=el('template-status');
    if(form.inert || form.hidden)return;
    const label=action==='save'?el('setup-name').value.trim():el('setup-list').value;
    if(action==='save' && (!label || !el('names').value.trim() || el('roster-error').textContent)){
      status.textContent='Enter a setup name and select contestants with distinct names.';return;
    }
    if(action==='load' && el('names').value.trim() &&
      !window.confirm('Replace the current contestants and portraits with this saved setup?'))return;
    const version=generation;
    form.inert=true;
    try{
      const token=await getToken();
      const current=()=>version===generation && session()?.access_token===token;
      let body={};
      if(action==='save')body={label,setup:await captureSetup()};
      if(action==='load')body={label};
      if(!current())return;
      const result=await request('/rest/v1/rpc/we_saved_setups',token,body);
      if(!current())return;
      const list=el('setup-list');
      if(action==='list'){
        list.replaceChildren(...result.map(name=>new Option(name,name)));
        status.textContent=result.length?'':'No saved setups yet.';
      }else if(action==='save'){
        list.add(new Option(result,result,true,true));
        el('setup-name').value='';
        status.textContent='Setup saved for future games.';
      }else{
        const cohosts=[...el('choices').querySelectorAll(':checked')].map(box=>box.value);
        restoreSetup({draft:{...result,cohosts},revision:draftRevision});
        el('draft-status').textContent='Loaded for this game. You can edit contestants before starting.';
        status.textContent='Loaded '+label+'.';
      }
      el('load-template').disabled=!list.options.length;
    }catch(e){if(version===generation)status.textContent=e.message;}
    finally{form.inert=false;}
  }
  el('saved-setups').ontoggle=()=>{if(el('saved-setups').open)void templateAction('list');};
  el('save-template').onclick=()=>templateAction('save');
  el('load-template').onclick=()=>templateAction('load');

  el('save-setup').onclick=async()=>{
    const form=el('setup');
    if(form.inert)return;
    form.inert=true;
    el('draft-status').textContent='Saving setup…';
    const version=generation;
    try{
      const token=await getToken();
      const draft=await captureSetup();
      if(version!==generation || token!==session()?.access_token)return;
      const result=await request('/rest/v1/rpc/we_setup_draft',token,{expected:draftRevision,draft});
      if(version!==generation || token!==session()?.access_token)return;
      draftRevision=result.revision;
      el('draft-status').textContent='Progress saved. You can close this page.';
    }catch(e){if(version===generation)el('draft-status').textContent=e.message;}
    finally{form.inert=false;}
  };
  function markSetupEdited(){
    if(draftRevision)el('draft-status').textContent='Unsaved setup changes.';
  }
  el('setup').addEventListener('change',markSetupEdited);
  function editPortraits(){
    const names=new Set(el('names').value.split('\n').map(n=>n.trim().replace(/\s+/g,' ')).filter(Boolean));
    for(const name of setupPhotos.keys())if(!names.has(name))setupPhotos.delete(name);
    const rows=new Map([...el('setup-photos').children].map(row=>[row.dataset.person,row]));
    if(!el('setup-portraits').open){el('setup-photos').replaceChildren();return;}
    const ordered=[];
    for(const name of names){
      const previous=rows.get(name);
      if(previous && previous.portrait===setupPhotos.get(name)){ordered.push(previous);continue;}
      const label=document.createElement('label'),input=document.createElement('input');
      label.textContent=name+(setupPhotos.has(name)?' (selected)':'');
      input.type='file'; input.accept='image/*'; input.setAttribute('aria-label','Setup portrait for '+name);
      input.onchange=()=>{previewPhoto(input,name,'Use photo',blob=>{setupPhotos.set(name,blob);editPortraits();markSetupEdited();});};
      label.append(input);
      if(setupPhotos.has(name))showThumbnail(label,setupPhotos.get(name),'Selected portrait for '+name);
      label.dataset.person=name;
      label.portrait=setupPhotos.get(name);
      ordered.push(label);
    }
    el('setup-photos').replaceChildren(...ordered);
  }
  el('setup-portraits').ontoggle=editPortraits;
  function syncRoster(){
    markSetupEdited();
    const selected=[...el('recipients').querySelectorAll(':checked')].map(box=>box.value);
    const guests=el('guests').value.split('\n').map(name=>name.trim().replace(/\s+/g,' ')).filter(Boolean);
    const roster=[...selected,...guests];
    el('names').value=roster.join('\n');
    const unique=new Set(),duplicates=new Set();
    for(const name of roster){const key=name.toLowerCase();if(unique.has(key))duplicates.add(name);unique.add(key);}
    el('roster-error').textContent=duplicates.size?'Use distinct names for: '+[...duplicates].join(', '):'';
    el('setup').querySelector('[type=submit]').disabled=!!duplicates.size;
    el('roster-count').textContent=unique.size+' contestant'+(unique.size===1?'':'s')+' selected';
    editPortraits();
  }
  el('guests').oninput=syncRoster;
  let attempt;
  el('setup').onsubmit=async event=>{
    event.preventDefault();
    const button=el('setup').querySelector('[type=submit]');
    if(button.disabled)return;
    button.disabled=true;el('setup').inert=true;
    try {
      const names=el('names').value.split(/\r?\n/).map(n=>n.trim()).filter(Boolean);
      const cohosts=[...el('choices').querySelectorAll(':checked')].map(n=>n.value);
      const payload=JSON.stringify({names,cohosts});
      if(attempt?.payload!==payload)attempt={payload,id:crypto.randomUUID()};
      const token=await getToken();
      const body={names,cohosts,request_id:attempt.id};
      if(draftRevision)body.expected=draftRevision;
      const result=await request('/rest/v1/rpc/'+(draftRevision?'we_start_drafted_game':'we_start_game'),token,body);
      const failed=[];
      for(const person of result.portraits || []){
        const file=setupPhotos.get(person.title);
        if(!file)continue;
        if(token!==session()?.access_token)return;
        try{await sendPhoto(result.id,person,file,token);}catch{failed.push(person.title);}
      }
      if(token===session()?.access_token){
        if(failed.length)window.alert('Game started. Retry these portraits in Game controls: '+failed.join(', '));
        location.replace('?game='+encodeURIComponent(result.id));
      }
    } catch(e){el('status').textContent=e.message;}
    finally{button.disabled=false;el('setup').inert=false;}
  };
  el('share-host').onclick=async()=>{
    try{await navigator.clipboard.writeText(location.href);el('status').textContent='Host link copied.';}
    catch{el('status').textContent='Copy the address from your browser to share with a co-host.';}
  };
  void start();
})();
