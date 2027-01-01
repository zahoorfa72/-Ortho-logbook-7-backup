import { RouteErrorBoundary } from "@/src/components/error-boundary";
export const ErrorBoundary = RouteErrorBoundary;
import { useMemo, useState } from "react";
import { ActivityIndicator, Alert, FlatList, Modal, Platform, Pressable, RefreshControl, ScrollView, Text, TextInput, View } from "react-native";
import * as ImagePicker from "expo-image-picker";
import * as DocumentPicker from "expo-document-picker";
import * as FileSystem from "expo-file-system/legacy";
import * as ImageManipulator from "expo-image-manipulator";
import * as Print from "expo-print";
import * as Sharing from "expo-sharing";
import { openDataUri, printHtmlWeb, readUriBase64Web } from "@/src/utils/web-file";
import { recognizeText } from "@/src/utils/ocr";
import { convertPage, getPdfInfo } from "@/src/utils/pdf-to-image";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { api } from "@/src/api/client";
import { uniqueId } from "@/src/utils/unique-temp-name";
import { checkAndSendImmediateLowStockAlerts } from "@/src/utils/low-stock-auto-report";
import { useAuth } from "@/src/auth/AuthContext";
import { PrimaryButton } from "@/src/components/PrimaryButton";
import { useToast } from "@/src/components/toast";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";

type StockAttachment = {
  id: string;
  name: string;
  mimeType: string;
  dataUri: string;
  size: number;
};

type StockRow = {
  id:string; groupId:string; categoryId:string; category:string; size:string; quantity:string;
  minimumStock:string; billImage:string;
};

const newRow=(groupId?:string):StockRow=>({
  id:Math.random().toString(36).slice(2),
  groupId:groupId||Math.random().toString(36).slice(2),
  categoryId:"",category:"",size:"",quantity:"",minimumStock:"1",billImage:""
});


const normalizeOcr=(v:string)=>String(v||"").toLowerCase().replace(/[^a-z0-9.]+/g," ").trim().replace(/\s+/g," ");
// "440mm" and "440 mm" are the same size; "LCP  Distal" and "LCP Distal" are
// the same category. Picker matching strips all separators (spaces, hyphens,
// slashes) so a saved size/category is found however it was typed, instead
// of being offered as "new" and creating a duplicate row.
const looseKey=(v:string)=>String(v||"").trim().toLowerCase().replace(/[^a-z0-9]/g,"").replace(/holes/g,"hole");
function editDistance(a:string,b:string){const x=normalizeOcr(a),y=normalizeOcr(b);const dp=Array.from({length:x.length+1},(_,i)=>Array.from({length:y.length+1},(_,j)=>i===0?j:j===0?i:0));for(let i=1;i<=x.length;i++)for(let j=1;j<=y.length;j++)dp[i][j]=Math.min(dp[i-1][j]+1,dp[i][j-1]+1,dp[i-1][j-1]+(x[i-1]===y[j-1]?0:1));return dp[x.length][y.length];}
function bestOcrMatch(text:string, options:string[]){const hay=normalizeOcr(text);let best={value:"",score:0};for(const value of options){const n=normalizeOcr(value);if(!n)continue;let score=hay.includes(n)?1:n.includes(hay)&&hay.length>2?.85:Math.max(0,1-editDistance(hay,n)/Math.max(hay.length,n.length,1));const tokens=n.split(" ").filter(t=>t.length>2);if(tokens.length&&tokens.every(t=>hay.includes(t)))score=Math.max(score,.82);if(score>best.score)best={value,score};}return best;}
function parseInvoiceOcr(text:string,categories:any[],inventory:any[]){
 const knownSizes=[...new Set((Array.isArray(inventory)?inventory:[]).map((x:any)=>String(x?.size||"").trim()).filter(Boolean))].sort((a,b)=>b.length-a.length);
 const categoryNames=(Array.isArray(categories)?categories:[]).map((x:any)=>String(x?.name||"").trim()).filter(Boolean);
 const lines=String(text||"").split(/\r?\n/).map(x=>x.replace(/[|]/g," ").replace(/\s+/g," ").trim()).filter(x=>x.length>=3);
 const out:StockRow[]=[];const seen=new Set<string>();let qtyColumnActive=false;
 for(const line of lines){
   // Quantities are only accepted after an explicit QTY/QUANTITY column heading,
   // or when the row itself explicitly labels a value as QTY/QUANTITY.
   if(/\b(?:QTY|QUANTITY)\b/i.test(line)&&/\b(?:ITEM|DESCRIPTION|PRODUCT|SIZE|QTY|QUANTITY)\b/i.test(line)){qtyColumnActive=true;continue;}
   if(/^(invoice|bill|date|total|subtotal|tax|gst|phone|address|customer|supplier|amount|discount|qty|quantity|description|item|product|price|rate|page)\b/i.test(line))continue;
   const matchedCategory=bestOcrMatch(line,categoryNames);let category=matchedCategory.score>=.42?matchedCategory.value:"";
   let sizes=knownSizes.filter(size=>normalizeOcr(line).includes(normalizeOcr(size)));
   // Orthopaedic size notation such as 4/5 and 5/5 is a size, never a quantity.
   const slashSize=line.match(/\b\d{1,2}\s*\/\s*\d{1,2}\b/);
   if(!sizes.length&&slashSize)sizes=[slashSize[0].replace(/\s/g,"")];
   const holeMatch=line.match(/\b(\d{1,2}(?:\s*[,/;]\s*\d{1,2})+)\s*(?:holes?|h)\b/i);
   if(holeMatch){sizes=holeMatch[1].split(/\s*[,/;]\s*/).map(n=>n.trim()).map(n=>knownSizes.find(s=>normalizeOcr(s)===normalizeOcr(n)||normalizeOcr(s).includes(n+" hole"))||(n+" Hole"));}
   if(!sizes.length){const hm=line.match(/\b(\d{1,2})\s*(?:holes?|h)\b/i);if(hm)sizes=[knownSizes.find(s=>normalizeOcr(s)===normalizeOcr(hm[1])||normalizeOcr(s).includes(hm[1]+" hole"))||(hm[1]+" Hole")];}
   if(!sizes.length){const sizeMatch=bestOcrMatch(line,knownSizes);if(sizeMatch.score>=.55)sizes=[sizeMatch.value];}
   const multiSizes=sizes.length>1;
   let quantity="";
   if(!multiSizes){
     const labeledQty=line.match(/\b(?:QTY|QUANTITY)\s*[:=#-]?\s*(\d+(?:\.\d+)?)\b/i);
     if(labeledQty&&Number(labeledQty[1])>0)quantity=labeledQty[1];
     else if(qtyColumnActive&&sizes.length){
       const sizeText=String(sizes[0]||"");
       const sizeAt=line.toLowerCase().indexOf(sizeText.toLowerCase());
       if(sizeAt>=0){
         const afterSize=line.slice(sizeAt+sizeText.length);
         const nextNumber=afterSize.match(/\b(\d+(?:\.\d+)?)\b/);
         if(nextNumber&&Number(nextNumber[1])>0)quantity=nextNumber[1];
       }
     }
   }
   if(!category){const m=bestOcrMatch(line,(Array.isArray(inventory)?inventory:[]).map((x:any)=>String(x?.category||x?.name||"")).filter(Boolean));if(m.score>=.52)category=m.value;}
   if(!category&&!sizes.length)continue;
   if(!sizes.length)sizes=[""];
   for(const size of sizes){const key=normalizeOcr(category+"|"+size+"|"+line);if(seen.has(key))continue;seen.add(key);const cat=(Array.isArray(categories)?categories:[]).find((x:any)=>normalizeOcr(x?.name)===normalizeOcr(category));out.push({...newRow("ocr-"+String(cat?.id||normalizeOcr(category))),category,categoryId:String(cat?.id||""),size,quantity:multiSizes?"":quantity,minimumStock:"1"});}
 }
 return out;
}

export default function StockScreen(){
  const styles=useStyles();
  const {colors}=useTheme();
  const insets=useSafeAreaInsets();
  const {user}=useAuth();
  const toast=useToast();
  const qc=useQueryClient();

  const [stockModal,setStockModal]=useState(false);
  const [editingReceipt,setEditingReceipt]=useState<any>(null);
  const [stockRows,setStockRows]=useState<StockRow[]>([]);
  const [stockDate,setStockDate]=useState(new Date().toISOString().slice(0,10));
  const [description,setDescription]=useState("");
  // Invoice files belong to the complete receipt batch, never to individual lines.
  const [receiptAttachments,setReceiptAttachments]=useState<StockAttachment[]>([]);
  const [editingBatchMeta,setEditingBatchMeta]=useState<any>(null);
  const [savingBatchMeta,setSavingBatchMeta]=useState(false);
  const [stockPicker,setStockPicker]=useState<"category"|"size"|null>(null);
  const [stockPickerRow,setStockPickerRow]=useState("");
  const [selectedSizeValues,setSelectedSizeValues]=useState<string[]>([]);
  const [stockSearch,setStockSearch]=useState("");
  const [ocrBusy,setOcrBusy]=useState(false);
  const [historyReceipt,setHistoryReceipt]=useState<any>(null);
  const [reportFromDate,setReportFromDate]=useState(new Date().toISOString().slice(0,7)+"-01");
  const [reportToDate,setReportToDate]=useState(new Date().toISOString().slice(0,10));
  const [exportingReport,setExportingReport]=useState(false);

  const {data:stockCategories=[]}=useQuery<any[]>({
    queryKey:["inventory-categories"],
    queryFn:()=>api.get("/inventory-categories"),
  });
  const {data:stockInventory=[]}=useQuery<any[]>({
    queryKey:["inventory","stock-picker"],
    queryFn:()=>api.get("/inventory"),
  });
  const {data:stockReceipts=[],isLoading,isRefetching,refetch}=useQuery<any[]>({
    queryKey:["inventory-purchase-receipts"],
    queryFn:()=>api.get("/stock-receipts"),
  });

  const stockGroups=useMemo(()=>{
    const groups=new Map<string,{groupId:string;categoryId:string;category:string;rows:StockRow[]}>();
    for(const row of stockRows){
      const groupId=String(row.groupId||row.id);
      let group=groups.get(groupId);
      if(!group){group={groupId,categoryId:String(row.categoryId||""),category:String(row.category||""),rows:[]};groups.set(groupId,group);}
      if(!group.categoryId&&row.categoryId)group.categoryId=String(row.categoryId);
      if(!group.category&&row.category)group.category=String(row.category);
      group.rows.push(row);
    }
    return [...groups.values()];
  },[stockRows]);

  const stockBatches=useMemo(()=>{
    const groups=new Map<string,{batchId:string;createdAt:string;addedDate:string;description:string;items:any[];attachments:StockAttachment[]}>();
    for(const r of (Array.isArray(stockReceipts)?stockReceipts:[])){
      const batchId=String(r.batch_id||r.id);
      let g=groups.get(batchId);
      if(!g){
        g={batchId,createdAt:String(r.created_at||""),addedDate:String(r.added_date||""),description:String(r.description||""),items:[],attachments:[]};
        groups.set(batchId,g);
      }
      g.items.push(r);
      if(!g.description && r.description)g.description=String(r.description);
      if(!g.addedDate && r.added_date)g.addedDate=String(r.added_date);
      for(const attachment of (Array.isArray(r.attachments)?r.attachments:[])){
        if(attachment?.dataUri&&!g.attachments.some(x=>x.id===attachment.id||x.dataUri===attachment.dataUri))g.attachments.push(attachment);
      }
      const legacyBill=String(r.bill_image||r.billImage||"");
      if(legacyBill.startsWith("data:")&&!g.attachments.some(x=>x.dataUri===legacyBill)){
        g.attachments.push({id:"legacy-"+String(r.id),name:"Previous invoice attachment",mimeType:legacyBill.startsWith("data:application/pdf")?"application/pdf":"image/jpeg",dataUri:legacyBill,size:Math.floor(legacyBill.length*0.75)});
      }
    }
    return [...groups.values()].sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)));
  },[stockReceipts]);

  const saveStock=useMutation({
    mutationFn:()=>{
      // Always resolve the category ID against the current saved category list.
      // Older rows and categories restored from backups can carry stale IDs.
      const normalizeRow = (row: StockRow) => {
        const categoryName = String(row.category || "").trim().replace(/\s+/g, " ");
        const matched = (Array.isArray(stockCategories) ? stockCategories : []).find((cat: any) =>
          String(cat?.id || "") === String(row.categoryId || "") ||
          (categoryName && looseKey(String(cat?.name || "")) === looseKey(categoryName))
        );
        if (!matched) throw new Error(categoryName ? `Inventory category "${categoryName}" not found. Please select the category again.` : "Select an inventory category for every item.");
        return { ...row, categoryId: String(matched.id), category: String(matched.name) };
      };
      if(editingReceipt){
        const row=normalizeRow(stockRows[0] || newRow());
        return api.put("/stock-receipts/"+encodeURIComponent(String(editingReceipt.id)),{
          categoryId:row.categoryId,category:row.category,size:row.size,
          quantity:Number(row.quantity)||0,minimumStock:Number(row.minimumStock)||0,
          addedDate:stockDate,billImage:row.billImage||"",description:description.trim(),
        });
      }
      return api.post("/inventory-bulk-add",{
        description:description.trim(),
        attachments:receiptAttachments,
        items:stockRows.map(source=>{
          const row=normalizeRow(source);
          return {
            categoryId:row.categoryId,category:row.category,size:row.size,
            quantity:Number(row.quantity)||0,minimumStock:Number(row.minimumStock)||0,
            addedDate:stockDate,billImage:row.billImage||"",
          };
        })
      });
    },
    onSuccess:()=>{
      void checkAndSendImmediateLowStockAlerts().then(result=>{
        if (/FAILED|failed|error|could not|missing/i.test(result) && !/disabled/i.test(result)) toast("Low-stock alert queued for retry. " + result.slice(0, 85), "info");
        else if (result.includes("sent successfully")) toast("Low-stock alert sent successfully.", "success");
      }).catch(()=>toast("Low-stock alert saved locally and will retry automatically.", "info"));
      qc.invalidateQueries({queryKey:["inventory"]});
      qc.invalidateQueries({queryKey:["inventory","stock-picker"]});
      qc.invalidateQueries({queryKey:["inventory-purchase-receipts"]});
      qc.invalidateQueries({queryKey:["inventory-categories"]});
      setStockModal(false);setStockRows([]);setEditingReceipt(null);setDescription("");setReceiptAttachments([]);
      toast(editingReceipt?"Receiving entry updated.":"Stock received successfully.","success");
    },
    onError:(e:any)=>toast(e?.message||"Could not save receiving stock.","error")
  });

  const openStock=()=>{
    setEditingReceipt(null);setStockRows([newRow()]);
    setStockDate(new Date().toISOString().slice(0,10));
    setDescription("");setReceiptAttachments([]);setStockModal(true);
  };

  const editReceipt=(r:any)=>{
    setEditingReceipt(r);
    setStockRows([{
      id:String(r.id),groupId:"edit-"+String(r.id),
      categoryId:String(r.category_id||""),category:String(r.category||""),
      size:String(r.size||""),quantity:String(Number(r.quantity)||0),
      minimumStock:String(Number(r.minimum_stock??r.minimumStock)||0),
      billImage:String(r.bill_image||r.billImage||""),
    }]);
    setStockDate(String(r.added_date||r.addedDate||new Date().toISOString().slice(0,10)));
    setDescription(String(r.description||""));
    setStockModal(true);
  };

  const editBatchMeta=(batch:any)=>{
    setEditingBatchMeta(batch);
    setStockDate(String(batch.addedDate||new Date().toISOString().slice(0,10)));
    setDescription(String(batch.description||""));
    setReceiptAttachments(Array.isArray(batch.attachments)?batch.attachments:[]);
  };

  const saveBatchMeta=async()=>{
    if(!editingBatchMeta)return;
    if(!/^\d{4}-\d{2}-\d{2}$/.test(stockDate)){toast("Use YYYY-MM-DD for the date.","error");return;}
    setSavingBatchMeta(true);
    try{
      await api.put("/stock-receipt-batches/"+encodeURIComponent(String(editingBatchMeta.batchId)),{
        addedDate:stockDate,description:description.trim(),attachments:receiptAttachments,
      });
      await qc.invalidateQueries({queryKey:["inventory-purchase-receipts"]});
      setEditingBatchMeta(null);
      setReceiptAttachments([]);
      toast("Receiving entry updated.","success");
    }catch(error:any){toast(error?.message||"Could not update the receiving entry.","error");}
    finally{setSavingBatchMeta(false);}
  };

  const deleteReceipt=(r:any)=>{
    Alert.alert("Delete received stock","Delete this receiving entry? Its quantity will be removed from available inventory.",[
      {text:"Cancel",style:"cancel"},
      {text:"Delete",style:"destructive",onPress:async()=>{
        try{
          await api.post("/stock-receipts/"+encodeURIComponent(String(r.id))+"/delete",{});
          qc.invalidateQueries({queryKey:["inventory"]});
          qc.invalidateQueries({queryKey:["inventory","stock-picker"]});
          qc.invalidateQueries({queryKey:["inventory-purchase-receipts"]});
          toast("Receiving entry deleted.","success");
        }catch(e:any){toast(e?.message||"Could not delete receiving entry.","error");}
      }}
    ] as any);
  };

  const updateRow=(id:string,patch:Partial<StockRow>)=>setStockRows(rows=>rows.map(r=>r.id===id?{...r,...patch}:r));

  const applyReceiptCategory=(groupId:string,category:{id:string;name:string})=>{
    setStockRows(rows=>rows.map(row=>{
      if(String(row.groupId||row.id)!==groupId)return row;
      const unchanged=String(row.categoryId||"")===category.id ||
        String(row.category||"").trim().toLowerCase()===category.name.trim().toLowerCase();
      return {...row,categoryId:category.id,category:category.name,size:unchanged?row.size:"",quantity:unchanged?row.quantity:""};
    }));
    setSelectedSizeValues([]);
  };

  const addAnotherItem=()=>{
    if(editingReceipt)return;
    setStockRows(rows=>rows.concat(newRow("group-"+Math.random().toString(36).slice(2))));
  };

  const removeSizeRow=(groupId:string,rowId:string)=>{
    setStockRows(rows=>{
      const groupRows=rows.filter(row=>String(row.groupId||row.id)===groupId);
      if(groupRows.length<=1)return rows.map(row=>row.id===rowId?{...row,size:"",quantity:""}:row);
      return rows.filter(row=>row.id!==rowId);
    });
  };

  const applySelectedSizes=()=>{
    const group=stockGroups.find(item=>item.groupId===stockPickerRow);
    if(!group?.categoryId||!group.category){toast("Select a category first.","error");return;}
    const selectedByKey=new Map<string,string>();
    selectedSizeValues.forEach(value=>{
      const size=String(value||"").trim();
      // "440mm" and "440 mm" are one size: dedupe on the loose key so one
      // save cannot create two rows for the same variant.
      if(size)selectedByKey.set(looseKey(size),size);
    });
    const selected=Array.from(selectedByKey.values());
    if(!selected.length){toast("Select at least one size.","error");return;}
    const existing=new Map<string,StockRow>();
    group.rows.forEach(row=>{
      const key=looseKey(row.size);
      if(key)existing.set(key,row);
    });
    const nextRows=selected.map(size=>{
      const old=existing.get(looseKey(size));
      return old?old:{...newRow(group.groupId),categoryId:group.categoryId,category:group.category,size,quantity:"",minimumStock:"1"};
    });
    setStockRows(rows=>{
      const firstIndex=rows.findIndex(row=>String(row.groupId||row.id)===group.groupId);
      const rest=rows.filter(row=>String(row.groupId||row.id)!==group.groupId);
      rest.splice(Math.max(0,Math.min(firstIndex,rest.length)),0,...nextRows);
      return rest;
    });
    closePicker();
  };

  const openReceiptAttachment=async(attachment:any)=>{
    try{
      const dataUri=String(attachment?.dataUri||"");
      const match=dataUri.match(/^data:([^;,]+);base64,([\s\S]+)$/);
      if(!match)throw new Error("This saved attachment has no readable file data.");
      const mimeType=String(attachment?.mimeType||match[1]||"application/octet-stream");
      const fallbackExt=mimeType==="application/pdf"?"pdf":mimeType==="image/png"?"png":"jpg";
      const safeName=String(attachment?.name||("stock-attachment."+fallbackExt)).replace(/[^a-zA-Z0-9._-]+/g,"_").slice(0,90);
      if(Platform.OS==="web"){openDataUri(dataUri);return;}
      const baseDir=FileSystem.cacheDirectory||FileSystem.documentDirectory;
      if(!baseDir)throw new Error("Private phone storage is not available.");
      const target=baseDir+uniqueId("stock-")+"-"+safeName;
      await FileSystem.writeAsStringAsync(target,match[2],{encoding:FileSystem.EncodingType.Base64});
      await Sharing.shareAsync(target,{mimeType,dialogTitle:"Open stock attachment"});
    }catch(error:any){
      toast("Could not open attachment: "+String(error?.message||error),"error");
    }
  };



  const addReceiptAttachment=(attachment:StockAttachment)=>{
    const currentBytes=receiptAttachments.reduce((sum,item)=>sum+(Number(item.size)||Math.floor(String(item.dataUri||"").length*0.75)),0);
    if(currentBytes+attachment.size>12*1024*1024){toast("Attachments for one receiving entry cannot exceed 12 MB in total.","error");return;}
    setReceiptAttachments(current=>[...current,attachment]);
  };
  const removeReceiptAttachment=(attachmentId:string)=>setReceiptAttachments(current=>current.filter(item=>item.id!==attachmentId));

  const pickReceiptImage=async()=>{
    const permission=await ImagePicker.requestMediaLibraryPermissionsAsync();
    if(!permission.granted){toast("Photo permission is required for the invoice image.","error");return;}
    const picked=await ImagePicker.launchImageLibraryAsync({mediaTypes:["images"],allowsEditing:true,quality:1});
    if(picked.canceled)return;
    const asset=picked.assets[0];
    if(!asset?.uri){toast("Could not read the invoice image.","error");return;}
    try{
      const actions:any[]=[];
      const width=Number(asset.width||0),height=Number(asset.height||0);
      if(width>1600||height>1600)actions.push(width>=height?{resize:{width:1600}}:{resize:{height:1600}});
      let result=await ImageManipulator.manipulateAsync(asset.uri,actions,{compress:0.58,format:ImageManipulator.SaveFormat.JPEG,base64:true});
      if(result.base64&&result.base64.length>1900000)result=await ImageManipulator.manipulateAsync(result.uri,[],{compress:0.42,format:ImageManipulator.SaveFormat.JPEG,base64:true});
      if(!result.base64||result.base64.length>2000000){toast("This image is too large after compression. Crop closer to the invoice and try again.","error");return;}
      addReceiptAttachment({id:Math.random().toString(36).slice(2),name:String(asset.fileName||"invoice-image.jpg"),mimeType:"image/jpeg",dataUri:"data:image/jpeg;base64,"+result.base64,size:Math.floor(result.base64.length*0.75)});
    }catch(error:any){toast("Could not compress invoice image: "+String(error?.message||error),"error");}
  };

  const pickReceiptPdf=async()=>{
    try{
      const picked=await DocumentPicker.getDocumentAsync({type:"application/pdf",copyToCacheDirectory:true,multiple:false});
      if(picked.canceled||!picked.assets?.length)return;
      const asset=picked.assets[0];
      if(!asset?.uri){toast("Could not open the selected PDF.","error");return;}
      const size=Number(asset.size||0);
      if(size>8*1024*1024){toast("Each invoice PDF must be 8 MB or smaller.","error");return;}
      const base64=Platform.OS==="web"?await readUriBase64Web(asset.uri):await FileSystem.readAsStringAsync(asset.uri,{encoding:FileSystem.EncodingType.Base64});
      if(!base64||base64.length>11_200_000){toast("The invoice PDF is empty or larger than 8 MB.","error");return;}
      addReceiptAttachment({id:Math.random().toString(36).slice(2),name:String(asset.name||"invoice.pdf"),mimeType:"application/pdf",dataUri:"data:application/pdf;base64,"+base64,size:size||Math.floor(base64.length*0.75)});
    }catch(error:any){toast("Could not attach invoice PDF: "+String(error?.message||error),"error");}
  };

  const scanInvoice=async()=>{
    if(ocrBusy)return;
    setOcrBusy(true);
    try{
      const picked=await DocumentPicker.getDocumentAsync({type:["image/*","application/pdf"],copyToCacheDirectory:true,multiple:false});
      if(picked.canceled||!picked.assets?.length)return;
      const asset=picked.assets[0];
      if(!asset?.uri){toast("Could not open the selected invoice.","error");return;}
      const isPdf=String(asset.mimeType||"").toLowerCase().includes("pdf")||String(asset.name||"").toLowerCase().endsWith(".pdf");
      let extracted="";
      let scannedAttachment:StockAttachment|null=null;
      if(isPdf){
        const size=Number(asset.size||0);
        if(size>8*1024*1024){toast("The invoice PDF must be 8 MB or smaller to attach it to this receipt.","error");return;}
        const info=await getPdfInfo(asset.uri);
        const pageCount=Math.max(0,Number(info?.pageCount)||0);
        if(!pageCount){toast("The selected PDF has no readable pages or is password protected.","error");return;}
        const pagesToScan=Math.min(pageCount,8);
        const pageText:string[]=[];
        for(let page=0;page<pagesToScan;page++){
          const rendered=await convertPage(asset.uri,page,{format:"jpeg",scale:1.6});
          const pageUri=String((rendered as any)?.uri||"");
          if(!pageUri)continue;
          const result=await recognizeText(pageUri);
          const text=String(result?.text||"").trim();
          if(text)pageText.push("Page "+(page+1)+":\n"+text);
        }
        extracted=pageText.join("\n\n");
        const base64=Platform.OS==="web"?await readUriBase64Web(asset.uri):await FileSystem.readAsStringAsync(asset.uri,{encoding:FileSystem.EncodingType.Base64});
        if(!base64||base64.length>11_200_000){toast("The invoice PDF is too large to attach. Choose a PDF under 8 MB.","error");return;}
        scannedAttachment={id:Math.random().toString(36).slice(2),name:String(asset.name||"invoice.pdf"),mimeType:"application/pdf",dataUri:"data:application/pdf;base64,"+base64,size:size||Math.floor(base64.length*0.75)};
      }else{
        const result=await recognizeText(asset.uri);
        extracted=String(result?.text||"").trim();
        const compressed=await ImageManipulator.manipulateAsync(asset.uri,[{resize:{width:1600}}],{compress:0.5,format:ImageManipulator.SaveFormat.JPEG,base64:true}).catch(()=>null as any);
        if(compressed?.base64)scannedAttachment={id:Math.random().toString(36).slice(2),name:String(asset.name||"invoice-image.jpg"),mimeType:"image/jpeg",dataUri:"data:image/jpeg;base64,"+compressed.base64,size:Math.floor(compressed.base64.length*0.75)};
      }
      if(extracted.length<5){toast("No readable invoice text found. Try a clearer, brighter photo/PDF with the full invoice visible.","error");return;}
      const suggestions=parseInvoiceOcr(extracted,stockCategories,stockInventory);
      setStockRows(suggestions.length?suggestions.map(r=>({...r,billImage:""})):[newRow()]);
      setReceiptAttachments(scannedAttachment?[scannedAttachment]:[]);
      setEditingReceipt(null);
      setDescription("OCR invoice: "+(asset.name||"stock invoice")+"\n\nExtracted text:\n"+extracted);
      setStockDate(new Date().toISOString().slice(0,10));
      setStockModal(true);
      if(suggestions.length)toast("OCR read the invoice and prepared "+suggestions.length+" editable stock suggestion(s). Check every category, size and quantity before saving.","success");
      else toast("Text was extracted, but no confident stock rows were found. Add rows manually and review extracted text in Description.","info");
    }catch(e:any){toast("OCR scan failed: "+String(e?.message||e||"Unknown error"),"error");}
    finally{setOcrBusy(false);}
  };

  const activePickerGroup=stockGroups.find(group=>group.groupId===stockPickerRow);
  const pickerCategoryId=String(activePickerGroup?.categoryId||"");
  const pickerCategoryName=String(activePickerGroup?.category||"").trim().toLowerCase();
  const categorySizes=(Array.isArray(stockInventory)?stockInventory:[]).filter((item:any)=>{
    const sameId=pickerCategoryId && String(item?.category_id||item?.categoryId||"")===pickerCategoryId;
    const sameName=pickerCategoryName && String(item?.category||"").trim().toLowerCase()===pickerCategoryName;
    return Boolean(sameId||sameName);
  });
  const pickerValues=stockPicker==="category"
    ? (Array.isArray(stockCategories)?stockCategories:[]).map(x=>({id:String(x?.id||""),label:String(x?.name||"").trim()})).filter(x=>x.id&&x.label)
    : [...new Set([...categorySizes.map((x:any)=>String(x?.size||"").trim()),...(activePickerGroup?.rows||[]).map(row=>row.size.trim())].filter(Boolean))]
      .sort((a,b)=>a.localeCompare(b,undefined,{numeric:true,sensitivity:"base"}))
      .map(x=>({id:x,label:x}));
  const filteredPicker=pickerValues.filter(x=>looseKey(x.label).includes(looseKey(stockSearch.trim())));
  // Never offer to create a size/category that already exists under a
  // different spelling: "440mm" must select saved "440 mm", not create it.
  const pickerSearchKey=looseKey(stockSearch.trim());
  const newOptionHidden=Boolean(stockSearch.trim()) && pickerValues.some(x=>looseKey(x.label)===pickerSearchKey);

  const openPicker=(groupId:string,type:"category"|"size")=>{
    const group=stockGroups.find(item=>item.groupId===groupId);
    if(!group){toast("Receiving category group not found.","error");return;}
    if(type==="size"&&!group.categoryId){toast("Select this item's category first, then choose its sizes.","error");return;}
    setStockPickerRow(groupId);
    setSelectedSizeValues(type==="size"?group.rows.map(row=>row.size.trim()).filter(Boolean):[]);
    setStockPicker(type);setStockSearch("");
  };
  const closePicker=()=>{setStockPicker(null);setStockSearch("");setSelectedSizeValues([]);};

  const exportStockReportPdf=async()=>{
    if(!/^\d{4}-\d{2}-\d{2}$/.test(reportFromDate)||!/^\d{4}-\d{2}-\d{2}$/.test(reportToDate)){
      toast("Enter both dates in YYYY-MM-DD format.","error");return;
    }
    if(reportFromDate>reportToDate){toast("From date must be before or equal to the To date.","error");return;}
    const rows=(Array.isArray(stockReceipts)?stockReceipts:[]).filter((row:any)=>{
      const day=String(row.added_date||row.addedDate||"").slice(0,10);
      return day>=reportFromDate && day<=reportToDate;
    }).sort((a:any,b:any)=>String(a.added_date||"").localeCompare(String(b.added_date||""))||String(a.created_at||"").localeCompare(String(b.created_at||"")));
    if(!rows.length){toast("No received-stock entries were found in this date range.","info");return;}
    const escapeHtml=(value:any)=>String(value??"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");
    const totalByUnit=new Map<string,number>();
    for(const row of rows){const unit=String(row.unit||"pcs");totalByUnit.set(unit,(totalByUnit.get(unit)||0)+(Number(row.quantity)||0));}
    const totals=[...totalByUnit.entries()].map(([unit,qty])=>qty+" "+unit).join(" · ");
    const body=rows.map((row:any)=>{
      const attachments=Array.isArray(row.attachments)?row.attachments:[];
      const names=attachments.map((item:any)=>String(item.name||"attachment")).concat(
        !attachments.length&&row.bill_image?["Legacy bill image"]:[]
      );
      return "<tr>"+
        "<td>"+escapeHtml(String(row.added_date||"").slice(0,10))+"</td>"+
        "<td>"+escapeHtml(row.category||row.name||"Inventory item")+"</td>"+
        "<td>"+escapeHtml(row.size||"—")+"</td>"+
        "<td class='num'>"+escapeHtml(Number(row.quantity)||0)+" "+escapeHtml(row.unit||"pcs")+"</td>"+
        "<td class='num'>"+escapeHtml(Number(row.minimum_stock)||0)+"</td>"+
        "<td>"+escapeHtml(row.description||"")+"</td>"+
        "<td>"+escapeHtml(names.join(", ")||"—")+"</td>"+
        "</tr>";
    }).join("");
    const html="<!doctype html><html><head><meta charset='utf-8'><style>"+
      "body{font-family:Arial,sans-serif;color:#18221f;padding:24px}h1{font-size:22px;margin:0 0 6px}p{margin:4px 0 16px;color:#555}.meta{margin-bottom:14px}table{width:100%;border-collapse:collapse;font-size:10px}th,td{border:1px solid #d7ddd9;padding:7px;text-align:left;vertical-align:top}th{background:#385347;color:#ffffff;font-weight:800}.num{text-align:right;white-space:nowrap}tfoot td{font-weight:bold}</style></head><body>"+
      "<h1>Received Stock Report</h1>"+
      "<p class='meta'>Date range: "+escapeHtml(reportFromDate)+" to "+escapeHtml(reportToDate)+"<br>Receipt lines: "+rows.length+"<br>Quantity totals by unit: "+escapeHtml(totals)+"</p>"+
      "<table><thead><tr><th>Date</th><th>Item</th><th>Size</th><th>Received</th><th>Minimum</th><th>Description</th><th>Entry invoice files</th></tr></thead><tbody>"+body+"</tbody></table>"+
      "</body></html>";
    setExportingReport(true);
    try{
      if(Platform.OS==="web"){await printHtmlWeb(html);}
      else{const file=await Print.printToFileAsync({html});
      await Sharing.shareAsync(file.uri,{mimeType:"application/pdf",dialogTitle:"Received Stock Report"});}
      toast("Received-stock PDF is ready to save or share.","success");
    }catch(error:any){
      toast("Could not create the received-stock PDF: "+String(error?.message||error),"error");
    }finally{
      setExportingReport(false);
    }
  };

  const submit=()=>{
    if(!/^\d{4}-\d{2}-\d{2}$/.test(stockDate)){toast("Use YYYY-MM-DD for the date.","error");return;}
    if(!stockRows.length){toast("Add at least one stock item.","error");return;}
    for(const row of stockRows){
      if(!row.category.trim()){toast("Select a category for every item.","error");return;}
      if(!row.size.trim()){toast("Select at least one size for every category group.","error");return;}
      if(Number(row.quantity)<=0){toast("Enter a quantity above 0 for every selected size.","error");return;}
    }
    saveStock.mutate();
  };

  if(user?.role!=="admin"){
    return <View style={[styles.container,{paddingTop:insets.top}]}>
      <View style={styles.center}><Ionicons name="lock-closed-outline" size={44} color={colors.muted}/><Text style={styles.blocked}>Administrator only</Text></View>
    </View>;
  }

  return <View style={styles.container}>
    <View style={[styles.header,{paddingTop:insets.top+spacing.sm}]}>
      <View style={{flex:1}}>
        <Text style={styles.title}>Stock</Text>
        <Text style={styles.subTitle}>Receive Stock is the only stock-entry option</Text>
      </View>
      <Pressable onPress={openStock} style={styles.stockBtn}>
        <Ionicons name="cube-outline" size={18} color={colors.brandPrimary}/>
        <Text style={styles.stockBtnText}>Receive Stock</Text>
      </Pressable>
    </View>

    <ScrollView refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={refetch}/>} contentContainerStyle={{padding:spacing.lg,paddingBottom:insets.bottom+spacing.xxl}}>
      <Text style={styles.sectionTitle}>Received Stock</Text>
      <Text style={[styles.stockHint,{marginBottom:spacing.md}]}>Each Save in Receive Stock creates a separate transaction. Only items saved together are grouped together.</Text>

      <View style={styles.exportCard}>
        <Text style={styles.exportTitle}>Download received-stock PDF</Text>
        <Text style={styles.stockHint}>Choose the receipt date range to include in the report.</Text>
        <View style={styles.reportDateRow}>
          <View style={{flex:1}}>
            <Text style={styles.fieldLabel}>From date</Text>
            <TextInput value={reportFromDate} onChangeText={setReportFromDate} placeholder="YYYY-MM-DD" placeholderTextColor={colors.muted} style={styles.stockInput}/>
          </View>
          <View style={{flex:1}}>
            <Text style={styles.fieldLabel}>To date</Text>
            <TextInput value={reportToDate} onChangeText={setReportToDate} placeholder="YYYY-MM-DD" placeholderTextColor={colors.muted} style={styles.stockInput}/>
          </View>
        </View>
        <Pressable disabled={exportingReport||isLoading} onPress={()=>void exportStockReportPdf()} style={[styles.exportButton,(exportingReport||isLoading)&&{opacity:0.6}]}>
          {exportingReport?<ActivityIndicator size="small" color={colors.onBrandPrimary}/>:<Ionicons name="document-text-outline" size={19} color={colors.onBrandPrimary}/>}
          <Text style={styles.exportButtonText}>{exportingReport?"Preparing PDF…":"Create PDF report"}</Text>
        </Pressable>
      </View>

      {isLoading?<View style={styles.centerBox}><ActivityIndicator size="large" color={colors.brandPrimary}/></View>:
       stockBatches.length?stockBatches.slice(0,100).map(batch=><View key={batch.batchId} style={styles.receivedCard}>
        <Text style={styles.meta}>Date</Text>
        <Text style={styles.receivedTitle}>{batch.addedDate||"—"}</Text>
        <View style={styles.batchMetaActions}>
          <Pressable onPress={()=>editBatchMeta(batch)} style={styles.editEntryBtn}>
            <Ionicons name="create-outline" size={17} color={colors.brandPrimary}/><Text style={styles.attachText}>Edit entry</Text>
          </Pressable>
        </View>
        {batch.description?<><Text style={[styles.meta,{marginTop:spacing.sm}]}>Description</Text><Text style={styles.descriptionText}>{batch.description}</Text></>:null}
        {batch.attachments.length?<View style={styles.batchAttachments}>
          <Text style={styles.meta}>Invoice attachments for this entry</Text>
          {batch.attachments.map((attachment:any)=><Pressable key={String(attachment.id)} onPress={()=>void openReceiptAttachment(attachment)} style={styles.savedAttachment}>
            <Ionicons name={attachment.mimeType==="application/pdf"?"document-text-outline":"image-outline"} size={15} color={colors.brandPrimary}/>
            <Text numberOfLines={1} style={styles.savedAttachmentName}>{attachment.name||"Open invoice attachment"}</Text>
            <Ionicons name="share-outline" size={15} color={colors.brandPrimary}/>
          </Pressable>)}
        </View>:null}

        {batch.items.map((s:any)=><View key={String(s.id)} style={styles.stockItem}>
          <View style={{flex:1}}>
            <Text style={styles.itemTitle}>{s.category||"Inventory item"}{s.size?" · "+s.size:""}</Text>
            <Text style={styles.meta}>Received {Number(s.quantity)||0} {s.unit||"pcs"}</Text>

          </View>
          <View style={styles.itemActions}>
            {s.inventory_id?<Pressable onPress={()=>setHistoryReceipt(s)} hitSlop={8}><Ionicons name="time-outline" size={20} color={colors.brandPrimary}/></Pressable>:null}
            <Pressable onPress={()=>editReceipt(s)} hitSlop={8}><Ionicons name="create-outline" size={20} color={colors.brandPrimary}/></Pressable>
            <Pressable onPress={()=>deleteReceipt(s)} hitSlop={8}><Ionicons name="trash-outline" size={20} color={colors.error}/></Pressable>
          </View>
        </View>)}
      </View>):<View style={styles.receivedEmpty}><Text style={styles.meta}>No received stock yet.</Text></View>}
    </ScrollView>

    <Modal visible={stockModal} transparent animationType="slide" onRequestClose={()=>setStockModal(false)}>
      <View style={styles.overlay}><View style={[styles.sheet,{paddingBottom:insets.bottom+spacing.lg}]}>
        <View style={styles.sheetHead}>
          <View style={{flex:1}}>
            <Text style={styles.sheetTitle}>{editingReceipt?"Edit Received Stock":"Receive Stock"}</Text>
            <Text style={styles.stockHint}>{editingReceipt?"Edit this item only. Use Edit entry on its receipt card to change the transaction date, description or invoice files.":"Date, description and invoice files apply once to this entire receiving entry."}</Text>
          </View>
          <Pressable onPress={()=>setStockModal(false)}><Ionicons name="close" size={24} color={colors.onSurface}/></Pressable>
        </View>

        <ScrollView keyboardShouldPersistTaps="handled">
          {!editingReceipt?<>
            <Text style={styles.fieldLabel}>Date</Text>
            <TextInput value={stockDate} onChangeText={setStockDate} placeholder="YYYY-MM-DD" placeholderTextColor={colors.muted} style={styles.stockInput}/>
            <Text style={styles.fieldLabel}>Description</Text>
            <TextInput value={description} onChangeText={setDescription} placeholder="Add description for this receiving transaction" placeholderTextColor={colors.muted} multiline textAlignVertical="top" style={[styles.stockInput,{minHeight:88,paddingTop:spacing.md}]}/>
            <Text style={styles.fieldLabel}>Invoice attachments (one set for this entry)</Text>
            <View style={{flexDirection:"row",gap:spacing.sm}}>
              <Pressable style={[styles.attachBtn,{flex:1}]} onPress={()=>void pickReceiptImage()}>
                <Ionicons name="image-outline" size={18} color={colors.brandPrimary}/><Text style={styles.attachText}>Add image</Text>
              </Pressable>
              <Pressable style={[styles.attachBtn,{flex:1}]} onPress={()=>void pickReceiptPdf()}>
                <Ionicons name="document-attach-outline" size={18} color={colors.brandPrimary}/><Text style={styles.attachText}>Add PDF</Text>
              </Pressable>
            </View>
            <Pressable disabled={ocrBusy||saveStock.isPending} style={[styles.attachBtn,(ocrBusy||saveStock.isPending)&&{opacity:0.6}]} onPress={()=>void scanInvoice()}>
              {ocrBusy?<ActivityIndicator size="small" color={colors.brandPrimary}/>:<Ionicons name="scan-outline" size={19} color={colors.brandPrimary}/>}
              <Text style={styles.attachText}>{ocrBusy?"Scanning invoice…":"Scan invoice with on-device OCR"}</Text>
            </Pressable>
            <Text style={[styles.stockHint,{marginTop:spacing.xs,marginBottom:spacing.sm}]}>Attachments are shared by every item in this receipt. OCR scans images and up to 8 PDF pages locally.</Text>
            {receiptAttachments.map(attachment=><View key={attachment.id} style={styles.attachmentRow}>
              <Ionicons name={attachment.mimeType==="application/pdf"?"document-text-outline":"image-outline"} size={17} color={colors.brandPrimary}/>
              <Text numberOfLines={1} style={styles.attachmentName}>{attachment.name}</Text>
              <Pressable onPress={()=>removeReceiptAttachment(attachment.id)} hitSlop={8}><Ionicons name="close-circle" size={19} color={colors.error}/></Pressable>
            </View>)}
          </>:null}
          {stockGroups.map((group,index)=><View key={group.groupId} style={styles.categoryGroupCard}>
            <View style={styles.stockCardHead}>
              <Text style={styles.stockCardTitle}>Item {index+1}</Text>
              {!editingReceipt&&stockGroups.length>1?<Pressable onPress={()=>setStockRows(rows=>rows.filter(row=>String(row.groupId||row.id)!==group.groupId))}><Ionicons name="trash-outline" size={19} color={colors.error}/></Pressable>:null}
            </View>
            <Text style={styles.fieldLabel}>Category</Text>
            <Pressable style={styles.stockDrop} onPress={()=>openPicker(group.groupId,"category")}>
              <Text style={group.category?styles.stockDropText:styles.stockDropPlaceholder}>{group.category||"Select category"}</Text>
              <Ionicons name="chevron-down" size={18} color={colors.muted}/>
            </Pressable>
            <Pressable disabled={!group.categoryId} style={[styles.selectSizesButton,!group.categoryId&&{opacity:0.55}]} onPress={()=>openPicker(group.groupId,"size")}>
              <Ionicons name="list-outline" size={18} color={colors.brandPrimary}/>
              <Text style={styles.attachText}>{group.rows.filter(row=>row.size.trim()).length?"Select sizes ("+group.rows.filter(row=>row.size.trim()).length+" selected)":"Select multiple sizes"}</Text>
            </Pressable>
            {group.rows.filter(row=>row.size.trim()).map(row=><View key={row.id} style={styles.stockCard}>
              <View style={styles.stockCardHead}>
                <Text style={styles.stockCardTitle}>{row.size}</Text>
                <Pressable onPress={()=>removeSizeRow(group.groupId,row.id)}><Ionicons name="trash-outline" size={18} color={colors.error}/></Pressable>
              </View>
              <View style={{flexDirection:"row",gap:spacing.sm}}>
                <TextInput value={row.quantity} onChangeText={v=>updateRow(row.id,{quantity:v.replace(/[^0-9.]/g,"")})} placeholder="Quantity received" keyboardType="number-pad" placeholderTextColor={colors.muted} style={[styles.stockInput,{flex:1}]}/>
                <TextInput value={row.minimumStock} onChangeText={v=>updateRow(row.id,{minimumStock:v.replace(/[^0-9.]/g,"")})} placeholder="Minimum stock" keyboardType="number-pad" placeholderTextColor={colors.muted} style={[styles.stockInput,{flex:1}]}/>
              </View>
            </View>)}
            {!group.rows.some(row=>row.size.trim())?<Text style={[styles.stockHint,{marginBottom:spacing.sm}]}>Select one or more sizes. Each size has its own quantity.</Text>:null}
          </View>)}

          {!editingReceipt?<Pressable style={styles.addAnotherStock} onPress={addAnotherItem}>
            <Ionicons name="add-circle-outline" size={20} color={colors.brandPrimary}/><Text style={styles.attachText}>Add another item</Text>
          </Pressable>:null}

          <PrimaryButton title={editingReceipt?"Update Received Stock":"Save Receive Stock"} onPress={submit} loading={saveStock.isPending}/>
          <Pressable style={styles.cancel} onPress={()=>setStockModal(false)}><Text style={styles.cancelText}>Cancel</Text></Pressable>
        </ScrollView>
      </View></View>
    </Modal>

    <Modal visible={!!editingBatchMeta} transparent animationType="slide" onRequestClose={()=>setEditingBatchMeta(null)}>
      <View style={styles.overlay}><View style={[styles.sheet,{paddingBottom:insets.bottom+spacing.lg}]}>
        <View style={styles.sheetHead}>
          <View style={{flex:1}}>
            <Text style={styles.sheetTitle}>Edit receiving entry</Text>
            <Text style={styles.stockHint}>These changes apply to every item in the transaction.</Text>
          </View>
          <Pressable onPress={()=>setEditingBatchMeta(null)}><Ionicons name="close" size={24} color={colors.onSurface}/></Pressable>
        </View>
        <ScrollView keyboardShouldPersistTaps="handled">
          <Text style={styles.fieldLabel}>Receipt date</Text>
          <TextInput value={stockDate} onChangeText={setStockDate} placeholder="YYYY-MM-DD" placeholderTextColor={colors.muted} style={styles.stockInput}/>
          <Text style={styles.fieldLabel}>Description</Text>
          <TextInput value={description} onChangeText={setDescription} multiline textAlignVertical="top" placeholder="Add description for this receiving transaction" placeholderTextColor={colors.muted} style={[styles.stockInput,{minHeight:88,paddingTop:spacing.md}]}/>
          <Text style={styles.fieldLabel}>Invoice attachments (whole entry)</Text>
          <View style={{flexDirection:"row",gap:spacing.sm}}>
            <Pressable style={[styles.attachBtn,{flex:1}]} onPress={()=>void pickReceiptImage()}><Ionicons name="image-outline" size={18} color={colors.brandPrimary}/><Text style={styles.attachText}>Add image</Text></Pressable>
            <Pressable style={[styles.attachBtn,{flex:1}]} onPress={()=>void pickReceiptPdf()}><Ionicons name="document-attach-outline" size={18} color={colors.brandPrimary}/><Text style={styles.attachText}>Add PDF</Text></Pressable>
          </View>
          {receiptAttachments.map(attachment=><View key={attachment.id} style={styles.attachmentRow}>
            <Ionicons name={attachment.mimeType==="application/pdf"?"document-text-outline":"image-outline"} size={17} color={colors.brandPrimary}/>
            <Text numberOfLines={1} style={styles.attachmentName}>{attachment.name}</Text>
            <Pressable onPress={()=>removeReceiptAttachment(attachment.id)} hitSlop={8}><Ionicons name="close-circle" size={19} color={colors.error}/></Pressable>
          </View>)}
          <PrimaryButton title="Save entry changes" onPress={()=>void saveBatchMeta()} loading={savingBatchMeta}/>
          <Pressable style={styles.cancel} onPress={()=>setEditingBatchMeta(null)}><Text style={styles.cancelText}>Cancel</Text></Pressable>
        </ScrollView>
      </View></View>
    </Modal>

    <Modal visible={!!stockPicker} transparent animationType="fade" onRequestClose={closePicker}>
      <View style={styles.pickerOverlay}><View style={styles.pickerCard}>
        <View style={styles.sheetHead}>
          <Text style={styles.sheetTitle}>{stockPicker==="category"?"Select Category":"Select Size"}</Text>
          <Pressable onPress={closePicker}><Ionicons name="close" size={22} color={colors.onSurface}/></Pressable>
        </View>
        <View style={styles.pickerSearch}>
          <Ionicons name="search" size={18} color={colors.muted}/>
          <TextInput autoFocus value={stockSearch} onChangeText={setStockSearch} placeholder={stockPicker==="category"?"Search categories":"Search sizes"} placeholderTextColor={colors.muted} style={styles.pickerInput}/>
        </View>
        {stockSearch.trim() && !newOptionHidden?<Pressable style={styles.newOption} onPress={async()=>{
          const term=stockSearch.trim();
          if(stockPicker==="category"){
            // The saved category may exist under a different spelling; use
            // it instead of creating a duplicate.
            const saved=(Array.isArray(stockCategories)?stockCategories:[]).find((cat:any)=>looseKey(String(cat?.name||""))===looseKey(term));
            if(saved){
              applyReceiptCategory(stockPickerRow,{id:String(saved.id),name:String(saved.name)});
              closePicker();
              return;
            }
            try{
              const cat=await api.post<any>("/inventory-categories",{name:term});
              applyReceiptCategory(stockPickerRow,{id:String(cat.id),name:String(cat.name)});
              qc.invalidateQueries({queryKey:["inventory-categories"]});
              closePicker();
            }catch(e:any){toast(e?.message||"Could not create category.","error");}
          }else if(editingReceipt){
            setSelectedSizeValues([term]);
          }else{
            const exists=selectedSizeValues.some(size=>looseKey(size)===looseKey(term));
            if(!exists)setSelectedSizeValues(current=>[...current,term]);
          }
        }}>
          <Ionicons name="add-circle-outline" size={19} color={colors.brandPrimary}/>
          <Text style={styles.newOptionText}>{stockPicker==="category"?"Create new category":"Add \""+stockSearch.trim()+"\" as a new size in "+(activePickerGroup?.category||"this category")}</Text>
        </Pressable>:null}
        <ScrollView keyboardShouldPersistTaps="handled" style={{maxHeight:360}}>
          {filteredPicker.length?filteredPicker.map(item=>{
            const selected=selectedSizeValues.some(size=>size.toLowerCase()===item.label.toLowerCase());
            return <Pressable key={String(item.id)} style={styles.pickerOption} onPress={()=>{
              if(stockPicker==="category"){
                applyReceiptCategory(stockPickerRow,{id:item.id,name:item.label});
                closePicker();
              }else if(editingReceipt){
                setSelectedSizeValues([item.label]);
              }else{
                setSelectedSizeValues(current=>selected
                  ? current.filter(size=>size.toLowerCase()!==item.label.toLowerCase())
                  : [...current,item.label]);
              }
            }}>
              <Text style={styles.pickerOptionText}>{item.label}</Text>
              {stockPicker==="size"?<Ionicons name={selected?"checkbox":"square-outline"} size={21} color={selected?colors.brandPrimary:colors.muted}/>:<Ionicons name="chevron-forward" size={17} color={colors.muted}/>}
            </Pressable>;
          }):<Text style={styles.pickerEmpty}>{stockPicker==="size"?(activePickerGroup?.category?"No saved sizes for this category yet. Search above to add a new size.":"Select a category before choosing a size."):"No saved categories found."}</Text>}
        </ScrollView>
        {stockPicker==="size"?<Pressable style={styles.applySizesButton} onPress={applySelectedSizes}>
          <Text style={styles.applySizesText}>{editingReceipt?"Use selected size":"Add selected sizes"} ({selectedSizeValues.length})</Text>
        </Pressable>:null}
      </View></View>
    </Modal>

    <StockHistoryModal item={historyReceipt} onClose={() => setHistoryReceipt(null)} />
  </View>;
}

function StockHistoryModal({ item, onClose }: { item: any | null; onClose: () => void }) {
  const { colors } = useTheme();
  const styles = useStyles();
  const { data = [] } = useQuery<any[]>({
    queryKey: ["inventory-history", item?.inventory_id],
    queryFn: async () => await api.get<any[]>("/inventory-history/" + item!.inventory_id),
    enabled: !!item?.inventory_id,
  });
  if (!item) return null;
  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.modalOverlay}>
        <View style={styles.modalCard}>
          <Text style={styles.modalTitle}>Item History</Text>
          <Text style={styles.historyName}>{String(item.category || "Inventory item")}{item.size ? " · " + item.size : ""}</Text>
          <FlatList initialNumToRender={8} maxToRenderPerBatch={6} updateCellsBatchingPeriod={50} windowSize={5} removeClippedSubviews={true}
            data={data}
            keyExtractor={(x: any) => String(x.kind || "movement") + ":" + String(x.id)}
            renderItem={({ item: h }: any) => (
              <View style={styles.historyRow}>
                <Text style={styles.historyType}>{h.kind === "receipt" ? "Received stock" : h.kind === "usage" ? "Used" : h.type}</Text>
                <Text style={styles.historyMeta}>
                  {h.amount > 0 ? "+" : ""}
                  {h.amount}{h.quantity_after != null ? " → " + h.quantity_after : ""}{h.user_name ? " · " + h.user_name : ""}
                </Text>
                {h.note ? <Text style={styles.historyMeta}>{h.note}</Text> : null}
                <Text style={styles.historyMeta}>{h.created_at ? new Date(h.created_at).toLocaleString() : ""}</Text>
              </View>
            )}
            ListEmptyComponent={<Text style={styles.historyMeta}>No history recorded for this item.</Text>}
          />
          <Pressable onPress={onClose} style={styles.cancel}>
            <Text style={[styles.cancelText, { color: colors.muted }]}>Close</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const useStyles=makeStyles(colors=>({
  container:{flex:1,backgroundColor:colors.surfaceSecondary},
  header:{flexDirection:"row",alignItems:"center",justifyContent:"space-between",paddingHorizontal:spacing.lg,paddingBottom:spacing.md,backgroundColor:colors.surface,borderBottomWidth:1,borderBottomColor:colors.border,gap:spacing.sm},
  title:{fontFamily:fontFamily.bold,fontSize:fontSize.xxl,color:colors.onSurface},
  subTitle:{fontSize:fontSize.xs,color:colors.muted,marginTop:2},
  stockBtn:{height:40,borderRadius:radius.md,paddingHorizontal:spacing.sm,borderWidth:1,borderColor:colors.border,backgroundColor:colors.surfaceSecondary,flexDirection:"row",alignItems:"center",gap:spacing.xs},
  stockBtnText:{fontFamily:fontFamily.semibold,color:colors.brandPrimary,fontSize:fontSize.xs},
  sectionTitle:{fontFamily:fontFamily.bold,fontSize:fontSize.lg,color:colors.onSurface},
  exportCard:{padding:spacing.md,borderWidth:1,borderColor:colors.border,borderRadius:radius.md,backgroundColor:colors.surface,marginBottom:spacing.md},
  exportTitle:{fontFamily:fontFamily.semibold,fontSize:fontSize.base,color:colors.onSurface,marginBottom:3},
  reportDateRow:{flexDirection:"row",gap:spacing.sm,marginTop:spacing.sm},
  exportButton:{minHeight:46,borderRadius:radius.md,backgroundColor:colors.brandPrimary,flexDirection:"row",alignItems:"center",justifyContent:"center",gap:spacing.sm,paddingHorizontal:spacing.md},
  exportButtonText:{fontFamily:fontFamily.semibold,color:colors.onBrandPrimary},
  attachmentMeta:{fontSize:fontSize.xs,color:colors.brandPrimary,marginTop:4},
  attachmentRow:{flexDirection:"row",alignItems:"center",gap:spacing.xs,paddingVertical:spacing.xs,paddingHorizontal:spacing.sm,backgroundColor:colors.surface,borderRadius:radius.sm,marginBottom:spacing.xs},
  attachmentName:{flex:1,fontSize:fontSize.xs,color:colors.onSurface},
  savedAttachment:{flexDirection:"row",alignItems:"center",gap:spacing.xs,paddingVertical:spacing.xs,paddingHorizontal:spacing.sm,marginTop:spacing.xs,borderRadius:radius.sm,backgroundColor:colors.surfaceSecondary},
  savedAttachmentName:{flex:1,fontSize:fontSize.xs,color:colors.brandPrimary},
  batchMetaActions:{flexDirection:"row",justifyContent:"flex-end",marginVertical:spacing.xs},
  editEntryBtn:{flexDirection:"row",alignItems:"center",gap:spacing.xs,paddingHorizontal:spacing.sm,paddingVertical:spacing.xs,borderRadius:radius.sm,backgroundColor:colors.surfaceSecondary},
  batchAttachments:{marginTop:spacing.sm,marginBottom:spacing.xs},
  receivedCard:{padding:spacing.md,borderWidth:1,borderColor:colors.border,borderRadius:radius.md,backgroundColor:colors.surface,marginBottom:spacing.sm},
  receivedTitle:{fontFamily:fontFamily.semibold,fontSize:fontSize.base,color:colors.onSurface},
  descriptionText:{fontSize:fontSize.sm,color:colors.onSurface,marginTop:3},
  stockItem:{flexDirection:"row",alignItems:"center",gap:spacing.sm,paddingVertical:spacing.sm,borderTopWidth:1,borderTopColor:colors.border,marginTop:spacing.sm},
  itemTitle:{fontFamily:fontFamily.semibold,fontSize:fontSize.base,color:colors.onSurface},
  itemActions:{flexDirection:"row",gap:spacing.md},
  meta:{fontSize:fontSize.xs,color:colors.muted,marginTop:3},
  receivedEmpty:{padding:spacing.md,borderWidth:1,borderColor:colors.border,borderRadius:radius.md,backgroundColor:colors.surface},
  overlay:{flex:1,backgroundColor:"rgba(15,23,42,0.4)",justifyContent:"flex-end"},
  sheet:{backgroundColor:colors.surface,borderTopLeftRadius:radius.lg,borderTopRightRadius:radius.lg,padding:spacing.lg,maxHeight:"92%"},
  sheetHead:{flexDirection:"row",alignItems:"center",justifyContent:"space-between",marginBottom:spacing.lg},
  sheetTitle:{fontFamily:fontFamily.bold,fontSize:fontSize.xl,color:colors.onSurface},
  stockHint:{fontSize:fontSize.xs,color:colors.muted,marginTop:2},
  fieldLabel:{fontFamily:fontFamily.semibold,fontSize:fontSize.sm,color:colors.onSurface,marginBottom:spacing.xs},
  categoryGroupCard:{padding:spacing.md,borderWidth:1,borderColor:colors.border,borderRadius:radius.md,backgroundColor:colors.surfaceSecondary,marginBottom:spacing.md},
  selectSizesButton:{minHeight:46,borderWidth:1,borderColor:colors.border,borderRadius:radius.md,backgroundColor:colors.surface,flexDirection:"row",alignItems:"center",justifyContent:"center",gap:spacing.xs,marginBottom:spacing.sm},
  applySizesButton:{minHeight:48,backgroundColor:colors.brandPrimary,borderRadius:radius.md,alignItems:"center",justifyContent:"center",marginTop:spacing.md},
  applySizesText:{fontFamily:fontFamily.semibold,color:colors.onBrandPrimary},
  stockCard:{padding:spacing.md,borderWidth:1,borderColor:colors.border,borderRadius:radius.md,backgroundColor:colors.surface,marginBottom:spacing.sm},
  stockCardHead:{flexDirection:"row",justifyContent:"space-between",alignItems:"center",marginBottom:spacing.sm},
  stockCardTitle:{fontFamily:fontFamily.semibold,color:colors.onSurface},
  stockDrop:{minHeight:48,borderWidth:1,borderColor:colors.border,borderRadius:radius.md,backgroundColor:colors.surface,paddingHorizontal:spacing.md,marginBottom:spacing.sm,flexDirection:"row",alignItems:"center",justifyContent:"space-between"},
  stockDropText:{color:colors.onSurface,fontFamily:fontFamily.medium},
  stockDropPlaceholder:{color:colors.muted},
  stockInput:{minHeight:48,borderWidth:1,borderColor:colors.border,borderRadius:radius.md,backgroundColor:colors.surface,paddingHorizontal:spacing.md,color:colors.onSurface,marginBottom:spacing.sm},
  attachBtn:{flexDirection:"row",alignItems:"center",justifyContent:"center",gap:spacing.xs,padding:spacing.md,borderWidth:1,borderColor:colors.border,borderRadius:radius.md,marginBottom:spacing.md},
  attachText:{fontFamily:fontFamily.semibold,color:colors.brandPrimary},
  addAnotherStock:{flexDirection:"row",alignItems:"center",justifyContent:"center",gap:spacing.xs,padding:spacing.md,borderWidth:1,borderColor:colors.border,borderRadius:radius.md,marginBottom:spacing.md},
  pickerOverlay:{flex:1,backgroundColor:"rgba(15,23,42,0.45)",justifyContent:"center",padding:spacing.lg},
  pickerCard:{backgroundColor:colors.surface,borderRadius:radius.lg,padding:spacing.lg,maxHeight:"78%"},
  pickerSearch:{flexDirection:"row",alignItems:"center",gap:spacing.sm,borderWidth:1,borderColor:colors.border,borderRadius:radius.md,paddingHorizontal:spacing.md,backgroundColor:colors.surfaceSecondary,marginBottom:spacing.sm},
  pickerInput:{flex:1,minHeight:44,color:colors.onSurface},
  newOption:{flexDirection:"row",alignItems:"center",gap:spacing.sm,padding:spacing.md,borderRadius:radius.sm,backgroundColor:colors.brandTertiary,marginBottom:spacing.xs},
  newOptionText:{flex:1,color:colors.brandPrimary,fontFamily:fontFamily.semibold},
  pickerOption:{flexDirection:"row",alignItems:"center",justifyContent:"space-between",padding:spacing.md,borderBottomWidth:1,borderBottomColor:colors.border},
  pickerOptionText:{color:colors.onSurface,fontFamily:fontFamily.medium},
  pickerEmpty:{padding:spacing.lg,textAlign:"center",color:colors.muted},
  cancel:{alignItems:"center",padding:spacing.md},
  cancelText:{fontFamily:fontFamily.semibold,color:colors.muted},
  modalOverlay:{flex:1,backgroundColor:"rgba(15,23,42,0.4)",justifyContent:"flex-end"},
  modalCard:{backgroundColor:colors.surface,borderTopLeftRadius:radius.lg,borderTopRightRadius:radius.lg,padding:spacing.lg,maxHeight:"85%"},
  modalTitle:{fontFamily:fontFamily.bold,fontSize:fontSize.xl,color:colors.onSurface,marginBottom:spacing.lg},
  historyName:{fontFamily:fontFamily.bold,fontSize:fontSize.lg,color:colors.onSurface,marginBottom:spacing.base},
  historyRow:{paddingVertical:spacing.base,borderBottomWidth:1,borderBottomColor:colors.border},
  historyType:{fontFamily:fontFamily.semibold,color:colors.onSurface},
  historyMeta:{fontSize:fontSize.sm,color:colors.muted,marginTop:spacing.xs},
  center:{flex:1,alignItems:"center",justifyContent:"center",gap:spacing.md},
  centerBox:{height:260,alignItems:"center",justifyContent:"center"},
  blocked:{fontFamily:fontFamily.bold,fontSize:fontSize.lg,color:colors.onSurface}
}));