// Read only image headers. A phone JPEG can contain millions of pixels even when the file is small.
async function photoResizeOptions(file){
  const bytes=new DataView(await file.slice(0,256*1024).arrayBuffer());
  let width,height;
  if(bytes.byteLength>=24 && bytes.getUint32(0)===0x89504e47 && bytes.getUint32(4)===0x0d0a1a0a){
    width=bytes.getUint32(16);height=bytes.getUint32(20);
  }else if(bytes.byteLength>=4 && bytes.getUint16(0)===0xffd8){
    let offset=2;
    while(offset+4<=bytes.byteLength && bytes.getUint8(offset)===0xff){
      const marker=bytes.getUint8(++offset);
      if(marker===0xff)continue;
      if(marker===0xda || marker===0xd9)break;
      const length=bytes.getUint16(++offset);
      if(length<2 || offset+length>bytes.byteLength)break;
      if(length>=7 && [0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)){
        height=bytes.getUint16(offset+3);width=bytes.getUint16(offset+5);break;
      }
      offset+=length;
    }
  }
  if(width && height && Math.max(width,height)<=1024)return {};
  // A single dimension preserves proportions, including auto-oriented phone photos.
  return height>width?{resizeHeight:1024}:{resizeWidth:1024};
}

window.giftPhotos={
  async encode(canvas){
    for(const quality of [.8,.6,.4]){
      const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',quality));
      if(blob && blob.size<=524288)return blob;
    }
    throw Error('Choose a smaller photo.');
  },
  async compress(file){
    const options=await photoResizeOptions(file);
    const bitmap=await createImageBitmap(file,options);
    const canvas=document.createElement('canvas');
    try{
      const scale=Math.min(1,1024/Math.max(bitmap.width,bitmap.height));
      canvas.width=Math.max(1,Math.round(bitmap.width*scale));
      canvas.height=Math.max(1,Math.round(bitmap.height*scale));
      canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);
    }finally{bitmap.close();}
    try{return await this.encode(canvas);}
    finally{canvas.width=canvas.height=1;}
  },
  show(parent,g,config,game,auth,token){
    if(!g.photo)return;
    const img=document.createElement('img');img.alt=g.title;img.width=96;img.dataset.photo=g.photo;parent.append(img);
    fetch(config.supabaseUrl+'/functions/v1/we-gift-photo',{method:'POST',cache:'no-store',
      headers:{apikey:config.publishableKey,'Content-Type':'application/json',...(auth?{Authorization:'Bearer '+auth}:{})},
      body:JSON.stringify({game,gift:g.id,photo:g.photo,token}),signal:AbortSignal.timeout(10000)})
    .then(async r=>{
      if(!r.ok)throw Error();
      const blob=await r.blob();
      if(!img.isConnected)return;
      const url=URL.createObjectURL(blob);
      img.onload=img.onerror=()=>URL.revokeObjectURL(url);
      img.src=url;
    }).catch(()=>{img.dataset.failed='true';img.alt='Photo unavailable';});
  }
};
