// @ts-check
/* checkConfigs 全分支覆盖：重名/管理地址/接口 IP/掩码/VLAN/SVI/接口复用。 */
'use strict';
const H=require('./_harness'); const {U,ok,eq}=H;
module.exports=async function run(){
  console.log('== checkConfigs 全分支 ==');
  const nodes=[
    {id:'n1',name:'SW1',mgmt:'10.0.0.1',mgmts:['10.0.0.1'],vlans:[{id:10,ip:'10.0.0.254',mask:24},{id:20,ip:'10.0.1.1',mask:30},{id:'',ip:'10.9.9.1'}]},
    {id:'n2',name:'SW1',mgmt:'10.0.0.1',mgmts:['10.0.0.1'],vlans:[{id:30,ip:'10.0.0.254',mask:24}]},
    {id:'n3',name:'R1',mgmt:'10.0.0.254',mgmts:['10.0.0.254']},
    {id:'n4',name:'R2',mgmt:'bad',mgmts:['bad'],vlans:[{id:40,ip:'10.0.0.0',mask:24}]}
  ];
  const links=[
    {id:'l1',a:'n1',b:'n2',aIp:'10.0.0.10',bIp:'10.0.0.11',aMask:24,bMask:24,aIf:'GE1',bIf:'GE2',aL2:false,bL2:true,aVlan:'bad',bVlan:'10',bVlanMode:'access'},
    {id:'l2',a:'n1',b:'n2',aIp:'10.0.0.99',bIp:'10.0.0.99',aMask:24,bMask:24,aIf:'GE1',bIf:'GE2',aL2:false,bL2:false},
    {id:'l3',a:'n1',b:'n3',aIp:'10.0.0.20',bIp:'10.0.0.21',aMask:24,bMask:25,aIf:'GE3',bIf:'GE3',aL2:false,bL2:false},
    {id:'l4',a:'n1',b:'n3',aIp:'10.0.0.30',bIp:'10.0.1.30',aMask:24,bMask:25,aIf:'GE4',bIf:'GE4',aL2:false,bL2:false},
    {id:'l5',a:'n1',b:'n2',aIf:'GE5',bIf:'GE5',aL2:true,bL2:true,aVlan:'10',bVlan:'20'},
    {id:'l6',a:'n1',b:'n2',aIp:'10.0.0.40',bIp:'10.0.0.41',aMask:24,bMask:24,aIf:'GE6',bIf:'GE6',aL2:false,bL2:true},
    {id:'l7',a:'n1',b:'n2',aIf:'GE7',bIf:'GE7',aL2:true,bL2:true,aVlan:'bad',bVlan:'10-20',bVlanMode:'access'},
    {id:'l8',a:'n3',b:'n4',aIp:'10.0.0.10',bIp:'10.0.0.11',aMask:24,bMask:24,aIf:'GE8',bIf:'GE8',aL2:false,bL2:false}
  ];
  const r=U.checkConfigs(nodes,links); const msgs=r.issues.map(i=>i.level+'|'+i.msg).join('\n');
  ok(r.ok===false,'含 error 时 ok=false');
  ok(/设备名「SW1」重复/.test(msgs),'重名设备告警');
  ok(/管理地址 10\.0\.0\.1 被多台设备/.test(msgs),'管理地址重复告警');
  ok(/管理地址 10\.0\.0\.254 同时被用作接口 IP/.test(msgs),'管理地址与接口 IP 冲突');
  ok(/IP 10\.0\.0\.10 被多个接口使用/.test(msgs)&&/同一链路两端/.test(msgs),'接口 IP 重复（含同链路提示）');
  ok(/两端不在同一网段/.test(msgs),'链路两端不同网段');
  ok(/10\.0\.0\.0\/24 vs 10\.0\.0\.0\/25/.test(msgs),'掩码差异链路明确报错');
  ok(/两端分别为二层\/三层接口/.test(msgs),'二层/三层桥接提示');
  ok(/VLAN「bad」无效/.test(msgs),'非法 VLAN 告警');
  ok(/access 模式 VLAN「10-20」含多个编号/.test(msgs),'access 多 VLAN 告警');
  ok(/两端 VLAN 不一致/.test(msgs),'二层链路 VLAN 不一致');
  ok(/接口 GE1 被 2 条链路同时使用/.test(msgs),'接口复用告警');
  ok(/不同掩码位/.test(msgs),'同网段掩码不一致');
  ok(/三层 VLAN 接口 VLAN20 在本设备上没有任何二层端口/.test(msgs),'SVI 无二层端口告警');
  const clean=U.checkConfigs([{id:'x',name:'X',mgmt:'1.1.1.1'}],[]); ok(clean.ok===true&&clean.issues.length===0,'干净拓扑无告警');
  const empty=U.checkConfigs(); ok(empty.ok===true&&empty.issues.length===0,'空入参安全');
};