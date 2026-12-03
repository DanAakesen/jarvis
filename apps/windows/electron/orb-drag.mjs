// Screen coordinates remain stable while the native window follows the cursor.
export function orbDrag(start,move,commit){
  let last=start, moved=false, ended=false;
  return {
    get moved(){return moved&&!ended;},
    sample(point){
      if(ended||!moved&&Math.hypot(point.x-start.x,point.y-start.y)<=6)return;
      if(point.x===last.x&&point.y===last.y)return;
      last=point;moved=true;
      move(point);
    },
    end(){
      if(ended)return;
      ended=true;
      if(moved)commit();
    }
  };
}
