// https://developer.apple.com/documentation/mapkit/unified-map-urls
export function mapLink(mode,destination,origin){
  const to=destination.trim(),from=origin.trim();
  if(!to||to.length>2048||from.length>300)return null;
  if(/^https?:/i.test(to)){
    try {
      const link=new URL(to);
      if(!["https://maps.apple.com","https://maps.apple"].includes(link.origin)||link.username||link.password)return null;
      if(mode==="search")return link.href;
      const point=link.searchParams.get("coordinate")||link.searchParams.get("ll")||link.searchParams.get("address");
      return point&&!/^https?:/i.test(point)?mapLink(mode,point,from):null;
    }catch{return null;}
  }
  if(to.length>300)return null;
  if(mode==="search"){
    if(/^-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$/.test(from)){
      const [lat,lon]=from.split(",").map(Number);
      if(Math.abs(lat)>90||Math.abs(lon)>180)return null;
      return "https://maps.apple.com/search?"+new URLSearchParams({query:to,center:from});
    }
    const query=from?to+" near "+from:to;
    return "https://maps.apple.com/search?"+new URLSearchParams({query});
  }
  if(!from||!["driving","walking"].includes(mode))return null;
  return "https://maps.apple.com/directions?"+new URLSearchParams({source:from,destination:to,mode});
}
