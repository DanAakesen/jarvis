import { createContext } from "react";
export const OpenPanelLink=createContext<((url:string)=>void)|null>(null);
