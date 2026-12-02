// https://developer.apple.com/documentation/mapkit/unified-map-urls
export function mapLink(mode,destination,origin){
  const to=destination.trim(),from=origin.trim();
  if(!to||to.length>300||from.length>300)return null;
  if(mode==="search"){
    const query=from?to+" near "+from:to;
    return "https://maps.apple.com/search?"+new URLSearchParams({query});
  }
  if(!from||!["driving","walking"].includes(mode))return null;
  return "https://maps.apple.com/directions?"+new URLSearchParams({source:from,destination:to,mode});
}
