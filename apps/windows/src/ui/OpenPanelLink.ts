import { createContext } from "react";
export const OpenPanelLink=createContext<((url:string)=>boolean)|null>(null);
