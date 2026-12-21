export type PhoneFix={latitude:number;longitude:number;accuracyMeters:number;observedAt:string;streetAddress?:string};
export function phoneFix(value:unknown):PhoneFix{
  const v=value as PhoneFix;
  if(!v||!Number.isFinite(v.latitude)||Math.abs(v.latitude)>90||!Number.isFinite(v.longitude)||Math.abs(v.longitude)>180||
    !Number.isFinite(v.accuracyMeters)||v.accuracyMeters<0||typeof v.observedAt!=="string"||
    !/^\d{4}-\d\d-\d\dT/.test(v.observedAt)||!Number.isFinite(Date.parse(v.observedAt))||
    (v.streetAddress!==undefined&&typeof v.streetAddress!=="string"))throw Error("The iPhone returned an incomplete location.");
  return {latitude:v.latitude,longitude:v.longitude,accuracyMeters:v.accuracyMeters,observedAt:v.observedAt,streetAddress:v.streetAddress?.trim()};
}
