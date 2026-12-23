import { RouteErrorBoundary } from "@/src/components/error-boundary";
export const ErrorBoundary = RouteErrorBoundary;
import { formatInventoryLabel } from "@/src/utils/inventory-label";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  FlatList,
  Modal,
  Pressable,
  RefreshControl,
  Text,
  TextInput,
  View,
} from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import { KeyboardAwareScrollView } from "@/src/components/keyboard";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";

import { api } from "@/src/api/client";
import { useAuth } from "@/src/auth/AuthContext";
import { EmptyState } from "@/src/components/EmptyState";
import { SortMenu } from "@/src/components/SortMenu";
import { Field } from "@/src/components/Field";
import { PinPromptModal } from "@/src/components/PinPromptModal";
import { PrimaryButton } from "@/src/components/PrimaryButton";
import { Segmented } from "@/src/components/Segmented";
import { useToast } from "@/src/components/toast";
import { usesNativeTabs } from "@/src/navigation";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";
import { hasAdminPin } from "@/src/utils/admin-pin";
import { buildInventoryHtml, generateAndSharePdf } from "@/src/utils/pdf";
import { checkAndSendImmediateLowStockAlerts } from "@/src/utils/low-stock-auto-report";

type InventoryItem = {
  id: string;
  name: string;
  quantity: number;
  unit: string;
  minimumStock: number;
  categoryId: string;
  category: string;
  size: string;
  lowStockTriggeredAt?: string;
};

export default function Inventory() {
  const styles = useStyles();
  const { colors, branding } = useTheme();
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const bottomChrome = usesNativeTabs ? insets.bottom : 0;
  const isAdmin = user?.role === "admin";
  const params = useLocalSearchParams<{ categoryId?: string; categoryName?: string }>();
  const selectedCategoryId = typeof params.categoryId === "string" ? params.categoryId : "";
  const listRef = useRef<FlatList<InventoryItem>>(null);

  // Opening a category is a param filter on this same tab route (via
  // dismissTo from Categories), so there is no screen to pop back to — and
  // this view used to have no back control at all. Clearing the params is
  // the way back: same mounted component, no remount, no data loss.
  const clearCategoryFilter = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
    router.setParams({ categoryId: undefined, categoryName: undefined } as any);
  }, []);

  const [tab, setTab] = useState("All");
  const [editItem, setEditItem] = useState<InventoryItem | null>(null);
  const [categoryPickerOpen, setCategoryPickerOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [inventorySort, setInventorySort] = useState<"name-asc" | "name-desc" | "size-asc" | "size-desc" | "qty-desc" | "qty-asc" | "low-first">("name-asc");
  const [historyItem, setHistoryItem] = useState<InventoryItem | null>(null);
  const [pinPromptOpen, setPinPromptOpen] = useState(false);
  const [pinExportMode, setPinExportMode] = useState<"inventory" | "new-low">("inventory");
  const [exporting, setExporting] = useState(false);
  const [exportingNewLow, setExportingNewLow] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  // Android hardware back while a category filter is active: clear the
  // filter instead of leaving the app. When an edit/history/category modal
  // is open, return false so the modal's own onRequestClose closes it.
  useFocusEffect(useCallback(() => {
    if (!selectedCategoryId) return undefined;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (editItem || historyItem || categoryPickerOpen) return false;
      clearCategoryFilter();
      return true;
    });
    return () => subscription.remove();
  }, [selectedCategoryId, editItem, historyItem, categoryPickerOpen, clearCategoryFilter]));

  const { data, isLoading, isError, refetch, isRefetching } = useQuery<InventoryItem[]>({
    // Fetch all items once and filter locally: older stock rows may have a valid
    // category name but a missing/stale categoryId, so server-side ID filtering hid them.
    queryKey: ["inventory"],
    queryFn: async () => await api.get<InventoryItem[]>("/inventory"),
  });
  const { data: categories = [] } = useQuery<{ id: string; name: string; itemCount?: number }[]>({
    queryKey: ["inventory-categories"],
    queryFn: () => api.get<{ id: string; name: string; itemCount?: number }[]>("/inventory-categories"),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["inventory"] });
    void queryClient.invalidateQueries({ queryKey: ["inventory-categories"] });
  };
  const updateCachedInventoryItem = (item: InventoryItem) => {
    queryClient.setQueryData<InventoryItem[]>(["inventory"], (current) =>
      current?.map((row) => row.id === item.id ? { ...row, ...item } : row) ?? current
    );
  };
  const isLowStock = useCallback((item: InventoryItem) => {
    const quantity = Number(item.quantity);
    const minimum = Number(item.minimumStock);
    return Number.isFinite(quantity) && Number.isFinite(minimum) && quantity <= minimum;
  }, []);
  const resolveCategory = (item: InventoryItem) => {
    const itemCategoryId = String(item.categoryId || "").trim();
    const itemCategoryName = String(item.category || "").trim();
    const matched = (Array.isArray(categories) ? categories : []).find((category) =>
      (itemCategoryId && String(category.id) === itemCategoryId) ||
      (itemCategoryName && String(category.name || "").trim().toLocaleLowerCase() === itemCategoryName.toLocaleLowerCase())
    );
    if (!matched) throw new Error(itemCategoryName
      ? `Inventory category "${itemCategoryName}" was not found. Re-select its saved category before saving.`
      : "Select a saved inventory category before saving this item.");
    return { categoryId: String(matched.id), category: String(matched.name) };
  };

  const updateItem = useMutation({
    mutationFn: (item: InventoryItem) => {
      const resolved = resolveCategory(item);
      return api.put(`/inventory/${item.id}`, {
        name: item.name,
        categoryId: resolved.categoryId,
        category: resolved.category,
        size: item.size,
        quantity: item.quantity,
        unit: item.unit,
        minimumStock: item.minimumStock,
      });
    },
    onSuccess: (_result, item) => {
      // Update the visible inventory cache immediately so a restocked item
      // disappears from Low Stock without waiting for a screen restart.
      updateCachedInventoryItem(item);
      invalidate();
      void checkAndSendImmediateLowStockAlerts().then(result => {
        if (/FAILED|failed|error|could not|missing/i.test(result) && !/disabled/i.test(result)) toast("Immediate low-stock alert failed. " + result.slice(0, 100), "error");
        else if (result.includes("sent")) toast("Immediate low-stock alert sent successfully.", "success");
      }).catch(() => toast("Immediate low-stock alert failed. Admin can retry it in Automatic Low Stock Reports.", "error"));
      toast("Item updated.", "success");
      setEditItem(null);
    },
    onError: (e: any) => toast(e?.message || "Update failed.", "error"),
  });

  const removeItem = useMutation({
    mutationFn: (id: string) => api.del(`/inventory/${id}`),
    onSuccess: () => {
      invalidate();
      toast("Item deleted.", "success");
      setEditItem(null);
    },
    onError: (e: any) => toast(e?.message || "Delete failed.", "error"),
  });

  const adjust = useMutation({
    mutationFn: (item: InventoryItem) => {
      const resolved = resolveCategory(item);
      return api.put(`/inventory/${item.id}`, {
        name: item.name,
        categoryId: resolved.categoryId,
        category: resolved.category,
        quantity: item.quantity,
        unit: item.unit,
        minimumStock: item.minimumStock,
      });
    },
    onSuccess: (_result, item) => { updateCachedInventoryItem(item); invalidate(); void checkAndSendImmediateLowStockAlerts().then(result => {
        if (/FAILED|failed|error|could not|missing/i.test(result) && !/disabled/i.test(result)) toast("Immediate low-stock alert failed. " + result.slice(0, 100), "error");
        else if (result.includes("sent")) toast("Immediate low-stock alert sent successfully.", "success");
      }).catch(() => toast("Immediate low-stock alert failed. Admin can retry it in Automatic Low Stock Reports.", "error")); },
    onError: (e: any) => toast(e?.message || "Update failed.", "error"),
  });

  const isNewLowStock = useCallback((item: InventoryItem) => {
    if (!isLowStock(item) || !item.lowStockTriggeredAt) return false;
    const t = new Date(item.lowStockTriggeredAt).getTime();
    if (!Number.isFinite(t)) return false;
    return Date.now() - t < 15 * 24 * 60 * 60 * 1000;
  }, [isLowStock]);

  const list = useMemo(() => {
    let items = (data || []).filter((i) => {
      if (selectedCategoryId) {
        const selectedCategory = categories.find((category) => String(category.id) === selectedCategoryId);
        const itemCategoryId = String(i.categoryId || "").trim();
        const itemCategoryName = String(i.category || "").trim().toLocaleLowerCase();
        // Match the category ID first; gracefully include legacy rows by category name.
        if (itemCategoryId !== selectedCategoryId &&
            !(selectedCategory && itemCategoryName === selectedCategory.name.trim().toLocaleLowerCase())) return false;
      }
      const s = search.trim().toLowerCase();
      return !s || String(i.name || "").toLowerCase().includes(s) || String(i.size || "").toLowerCase().includes(s) || String(i.category || "").toLowerCase().includes(s);
    });
    if (tab === "New Low Stock") items = items.filter(isNewLowStock);
    else if (tab === "Low Stock") items = items.filter(isLowStock);
    items = [...items].sort((a, b) => {
      const catCmp = String(a.category || "Uncategorized").localeCompare(
        String(b.category || "Uncategorized"),
        undefined,
        { numeric: true, sensitivity: "base" },
      );
      if (catCmp !== 0) return catCmp;
      if (inventorySort === "name-desc") return formatInventoryLabel(b.category, b.name, b.size).localeCompare(formatInventoryLabel(a.category, a.name, a.size), undefined, { numeric: true, sensitivity: "base" });
      if (inventorySort === "size-asc" || inventorySort === "size-desc") {
        const sizeNumber = (value: string) => {
          const match = String(value || "").match(/-?\d+(?:\.\d+)?/);
          return match ? Number(match[0]) : Number.POSITIVE_INFINITY;
        };
        const an = sizeNumber(a.size);
        const bn = sizeNumber(b.size);
        if (an !== bn) return inventorySort === "size-asc" ? an - bn : bn - an;
        const ac = (a.size || "").localeCompare(b.size || "", undefined, { numeric: true, sensitivity: "base" });
        return inventorySort === "size-asc" ? ac : -ac;
      }
      if (inventorySort === "qty-desc") return Number(b.quantity) - Number(a.quantity);
      if (inventorySort === "qty-asc") return Number(a.quantity) - Number(b.quantity);
      if (inventorySort === "low-first") {
        const al = a.quantity <= a.minimumStock;
        const bl = b.quantity <= b.minimumStock;
        if (al !== bl) return al ? -1 : 1;
        return Number(a.quantity) - Number(b.quantity);
      }
      return formatInventoryLabel(a.category, a.name, a.size).localeCompare(formatInventoryLabel(b.category, b.name, b.size), undefined, { numeric: true, sensitivity: "base" });
    });
    return items;
  }, [data, tab, search, inventorySort, isLowStock, isNewLowStock, selectedCategoryId, categories]);

  // Memoize once per inventory update. Computing this inside renderItem made
  // every visible row scan the entire list, causing quadratic work on large lists.
  const newLowStockCount = useMemo(
    () => list.reduce((count, item) => count + (isNewLowStock(item) ? 1 : 0), 0),
    [list, isNewLowStock],
  );

  const changeQty = (item: InventoryItem, delta: number) => {
    const next = Math.max(0, item.quantity + delta);
    adjust.mutate({ ...item, quantity: next });
  };

  const openEdit = (item: InventoryItem) => {
    setEditItem(item);
  };

  const saveEdit = () => {
    if (!editItem) return;
    if (editItem.quantity < 0) {
      toast("Quantity cannot be negative.", "error");
      return;
    }
    updateItem.mutate(editItem);
  };

  const confirmDelete = () => {
    if (!editItem) return;
    const target = editItem;
    Alert.alert(
      "Delete item?",
      `Delete "${target.name}"? This also removes its stock history. This cannot be undone.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: () => removeItem.mutate(target.id),
        },
      ],
    );
  };

  const toggleInventory = (id: string) => setSelectedIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);
  const selectAllInventory = () => setSelectedIds(selectedIds.length === list.length ? [] : list.map((x) => x.id));
  const deleteSelectedInventory = () => {
    if (!selectedIds.length) return;
    Alert.alert("Delete inventory items?", `Delete ${selectedIds.length} selected item(s)? This cannot be undone.`, [
      { text:"Cancel", style:"cancel" },
      { text:"Delete", style:"destructive", onPress: async () => {
        try {
          await api.post("/inventory-bulk-delete", { ids: selectedIds });
          setSelectedIds([]);
          setSelectMode(false);
          invalidate();
          queryClient.invalidateQueries({ queryKey: ["inventory-categories"] });
          toast("Selected inventory items deleted.", "success");
        }
        catch(e:any) { toast(e?.message || "Could not delete selected items.", "error"); }
      }}
    ]);
  };

  const doNewLowExport = useCallback(async () => {
    const items = list.filter(isNewLowStock);
    if (!items.length) {
      toast("No new low-stock items in the last 15 days.", "info");
      return;
    }
    setExportingNewLow(true);
    try {
      const html = buildInventoryHtml(branding, items, true, "New Low Stock — Last 15 Days");
      await generateAndSharePdf(html, "New Low Stock — Last 15 Days");
    } catch (e: any) {
      toast(e?.message || "Could not create new low stock PDF.", "error");
    } finally {
      setExportingNewLow(false);
    }
  }, [branding, list, isNewLowStock, toast]);

  const requestNewLowExport = useCallback(async () => {
    setPinExportMode("new-low");
    if (await hasAdminPin()) setPinPromptOpen(true);
    else doNewLowExport();
  }, [doNewLowExport]);

  const doExport = useCallback(async () => {
    const items = list;
    if (!items.length) {
      toast("Inventory is empty.", "info");
      return;
    }
    setExporting(true);
    try {
      const html = buildInventoryHtml(branding, items, tab === "Low Stock" || tab === "New Low Stock", search.trim() ? `Inventory Search — ${search.trim()}` : tab === "New Low Stock" ? "New Low Stock — Last 15 Days" : tab === "Low Stock" ? "Low Stock Report" : "Inventory");
      await generateAndSharePdf(html, tab === "Low Stock" ? "Low Stock Report" : "Inventory");
    } catch (e: any) {
      toast(e?.message || "Could not create PDF.", "error");
    } finally {
      setExporting(false);
    }
  }, [branding, list, tab, search, toast]);

  const requestExport = useCallback(async () => {
    setPinExportMode("inventory");
    if (await hasAdminPin()) setPinPromptOpen(true);
    else doExport();
  }, [doExport]);

  return (
    <View style={styles.container}>
      <View style={[styles.header, { paddingTop: insets.top + spacing.sm }]}>
        <View style={styles.headerTop}>
          {selectedCategoryId ? (
            <Pressable
              testID="inventory-category-back"
              accessibilityLabel="Back to all inventory"
              onPress={clearCategoryFilter}
              style={styles.iconBtn}
            >
              <Ionicons name="arrow-back" size={21} color={colors.onSurface} />
            </Pressable>
          ) : null}
          <View style={{ flex: 1 }}>
            <Text style={styles.title} numberOfLines={1}>
              {typeof params.categoryName === "string" && params.categoryName.trim()
                ? params.categoryName.trim()
                : "Inventory"}
            </Text>
            {typeof params.categoryName === "string" && params.categoryName.trim() ? (
              <Text style={{ fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.muted }}>
                Items in this category
              </Text>
            ) : null}
          </View>
          {isAdmin && selectMode ? <View style={{flexDirection:"row",alignItems:"center",gap:spacing.xs,marginLeft:spacing.sm}}><Pressable testID="inventory-select-all" onPress={selectAllInventory} style={styles.iconBtn}><Text style={styles.headerActionText}>{selectedIds.length===list.length && list.length ? "Clear" : "All"}</Text></Pressable>{selectedIds.length ? <Pressable testID="inventory-bulk-delete" onPress={deleteSelectedInventory} style={styles.iconBtn}><Ionicons name="trash-outline" size={20} color={colors.error}/></Pressable>:null}</View>:null}
          <View style={{ flexDirection: "row", gap: spacing.sm }}>
            {isAdmin ? (
              <Pressable
                testID="inventory-export-pdf"
                onPress={tab === "New Low Stock" ? requestNewLowExport : requestExport}
                style={styles.iconBtn}
                disabled={tab === "New Low Stock" ? exportingNewLow : exporting}
              >
                {(tab === "New Low Stock" ? exportingNewLow : exporting) ? (
                  <ActivityIndicator size="small" color={colors.brandPrimary} />
                ) : (
                  <Ionicons name="document-text-outline" size={20} color={colors.brandPrimary} />
                )}
              </Pressable>
            ) : null}
            {isAdmin ? (
              <Pressable
                testID="inventory-new-low-export-pdf"
                onPress={requestNewLowExport}
                style={styles.iconBtn}
                disabled={exportingNewLow}
              >
                {exportingNewLow ? (
                  <ActivityIndicator size="small" color={colors.brandPrimary} />
                ) : (
                  <Ionicons name="alert-circle-outline" size={20} color={colors.brandPrimary} />
                )}
              </Pressable>
            ) : null}
            {isAdmin ? (
              <Pressable testID="inventory-usage-button" style={styles.iconBtn} onPress={() => router.push("/inventory-usage")}>
                <Ionicons name="analytics-outline" size={20} color={colors.brandPrimary} />
              </Pressable>
            ) : null}
            {isAdmin ? (
              <Pressable testID="categories-button" style={styles.iconBtn} onPress={() => router.navigate("/categories" as any)}>
                <Ionicons name="layers-outline" size={20} color={colors.brandPrimary} />
              </Pressable>
            ) : null}
          </View>
        </View>
        <Segmented options={["All", "New Low Stock", "Low Stock"]} value={tab} onChange={setTab} testIDPrefix="inv-tab" />
        <View style={styles.searchWrap}>
          <Ionicons name="search" size={18} color={colors.muted} />
          <TextInput
            testID="inventory-search-input"
            value={search}
            onChangeText={setSearch}
            placeholder="Search inventory..."
            placeholderTextColor={colors.muted}
            style={styles.searchInput}
          />
        </View>
        <View style={{ marginTop: spacing.sm }}>
          <SortMenu
            value={inventorySort}
            onChange={setInventorySort}
            testID="inventory-sort"
            options={[
              { value: "name-asc", label: "Item — A to Z" },
              { value: "name-desc", label: "Item — Z to A" },
              { value: "size-asc", label: "Size / holes — Low to high" },
              { value: "size-desc", label: "Size / holes — High to low" },
              { value: "qty-desc", label: "Quantity — High to low" },
              { value: "qty-asc", label: "Quantity — Low to high" },
              { value: "low-first", label: "Low stock — First" },
            ]}
          />
        </View>
      </View>

      {isLoading ? (
        <View style={styles.center}>
          <ActivityIndicator size="large" color={colors.brandPrimary} />
        </View>
      ) : isError ? (
        <View style={styles.center}>
          <EmptyState icon="cloud-offline-outline" title="Local database error" subtitle="Pull to reload the local inventory." />
        </View>
      ) : (
        <FlatList initialNumToRender={8} maxToRenderPerBatch={6} updateCellsBatchingPeriod={50} windowSize={5} removeClippedSubviews={true}
          ref={listRef}
          data={list}
          keyExtractor={(i) => i.id}
          contentContainerStyle={{ padding: spacing.lg, paddingBottom: bottomChrome + spacing.xl, flexGrow: 1 }}
          refreshControl={
            <RefreshControl refreshing={isRefetching} onRefresh={refetch} tintColor={colors.brandPrimary} />
          }
          ListEmptyComponent={
            <EmptyState
              icon="cube-outline"
              title={tab === "New Low Stock" ? "No new low-stock items" : tab === "Low Stock" ? "No low-stock items" : "Inventory is empty"}
              subtitle={tab === "New Low Stock" ? "No item has newly reached minimum stock in the last 15 days." : tab === "Low Stock" ? "All items currently at or below their minimum stock quantity are shown here, regardless of how long they have been low." : "Use Receive Stock to add stock."}
            />
          }
          renderItem={({ item, index }) => {
            const low = isLowStock(item);
            const newLow = isNewLowStock(item);
            const prevCategory = index > 0 ? String(list[index - 1]?.category || "Uncategorized") : "";
            const thisCategory = String(item.category || "Uncategorized");
            const showCategoryHeader = index === 0 || prevCategory !== thisCategory;
            return (
              <>
                {showCategoryHeader ? (
                  <View style={{ marginBottom: spacing.sm, marginTop: index === 0 ? 0 : spacing.base }}>
                    <Text style={{ fontFamily: fontFamily.bold, fontSize: fontSize.base, color: colors.brandPrimary }}>
                      {thisCategory}
                    </Text>
                    <Text style={{ fontFamily: fontFamily.regular, fontSize: fontSize.xs, color: colors.muted }}>
                      Implants / items in this category
                    </Text>
                  </View>
                ) : null}
              <Pressable style={[styles.row, selectedIds.includes(item.id) && styles.selectedRow]} testID={`inventory-row-${item.id}`} onPress={() => selectMode ? toggleInventory(item.id) : openEdit(item)} onLongPress={() => { if(isAdmin){setSelectMode(true);toggleInventory(item.id);}}}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.itemName} numberOfLines={2}>
                    {formatInventoryLabel(item.category, item.name, item.size)}
                  </Text>
                  <View style={styles.metaRow}>
                    <Text style={[styles.qty, low && styles.qtyLow]}>
                      {item.quantity} {item.unit}
                    </Text>
                    <Text style={styles.meta}>· Min {item.minimumStock}</Text>
                    {low && (
                      <View style={styles.lowBadge}>
                        <Ionicons name="alert-circle" size={12} color={colors.onWarning} />
                        <Text style={styles.lowText}>{tab === "New Low Stock" ? "NEW • 15 DAYS" : "LOW"}</Text>
                      </View>
                    )}
                  </View>
                </View>
                <View style={styles.stepper}>
                  <Pressable
                    onPress={(e:any)=>{e.stopPropagation?.();setHistoryItem(item);}}
                    style={styles.smallBtn}
                    testID={`inv-history-${item.id}`}
                  >
                    <Ionicons name="time-outline" size={18} color={colors.brandPrimary} />
                  </Pressable>
                  {isAdmin ? (
                    <Pressable
                      onPress={(e:any)=>{e.stopPropagation?.();openEdit(item);}}
                      style={styles.smallBtn}
                      testID={`inv-edit-${item.id}`}
                    >
                      <Ionicons name="create-outline" size={18} color={colors.brandPrimary} />
                    </Pressable>
                  ) : null}
                  <Pressable
                    testID={`inv-dec-${item.id}`}
                    style={styles.stepBtn}
                    onPress={(e:any)=>{e.stopPropagation?.();changeQty(item,-1);}}
                  >
                    <Ionicons name="remove" size={20} color={colors.onSurface} />
                  </Pressable>
                  <Pressable
                    testID={`inv-inc-${item.id}`}
                    style={styles.stepBtn}
                    onPress={(e:any)=>{e.stopPropagation?.();changeQty(item,1);}}
                  >
                    <Ionicons name="add" size={20} color={colors.onSurface} />
                  </Pressable>
                </View>
              </Pressable>
              </>
            );
          }}
        />
      )}

      <Modal visible={categoryPickerOpen} transparent animationType="slide" onRequestClose={() => setCategoryPickerOpen(false)}>
        <View style={styles.modalOverlay}>
          <View style={[styles.modalCard, { paddingBottom: insets.bottom + spacing.lg, maxHeight: "75%" }]}>
            <View style={styles.modalHandle} />
            <Text style={styles.modalTitle}>Choose Category</Text>
            <FlatList initialNumToRender={8} maxToRenderPerBatch={6} updateCellsBatchingPeriod={50} windowSize={5} removeClippedSubviews={true}
              data={categories}
              keyExtractor={(item) => String(item.id)}
              ListEmptyComponent={<Text style={{ color: colors.muted, paddingVertical: spacing.lg }}>No categories found. Add a category first.</Text>}
              renderItem={({ item }) => (
                <Pressable
                  testID={`choose-category-${item.id}`}
                  onPress={() => {
                    if (editItem) setEditItem({ ...editItem, categoryId: String(item.id), category: String(item.name) });
                    setCategoryPickerOpen(false);
                  }}
                  style={[styles.categoryOption, { borderBottomColor: colors.border }]}
                >
                  <Text style={{ color: colors.onSurface, fontFamily: fontFamily.medium, fontSize: fontSize.base }}>{item.name}</Text>
                  {String(editItem?.categoryId || "") === String(item.id) ? <Ionicons name="checkmark-circle" size={20} color={colors.brandPrimary} /> : null}
                </Pressable>
              )}
            />
            <PrimaryButton title="Cancel" variant="secondary" onPress={() => setCategoryPickerOpen(false)} />
          </View>
        </View>
      </Modal>

      <Modal visible={!!editItem} transparent animationType="slide" onRequestClose={() => setEditItem(null)}>
        <View style={styles.modalOverlay}>
          <View style={[styles.modalCard, { paddingBottom: insets.bottom + spacing.lg }]}>
            <View style={styles.modalHandle} />
            <Text style={styles.modalTitle}>Edit Inventory Item</Text>
            {editItem ? (
              <KeyboardAwareScrollView bottomOffset={40} keyboardShouldPersistTaps="handled">
                <Text style={styles.fieldLabel}>Category</Text>
                <Pressable
                  testID="edit-category-input"
                  accessibilityRole="button"
                  onPress={() => setCategoryPickerOpen(true)}
                  style={[styles.categorySelectButton, { borderColor: colors.border, backgroundColor: colors.surface }]}
                >
                  <Text style={{ color: colors.onSurface, fontFamily: fontFamily.medium, fontSize: fontSize.base }}>
                    {editItem.category || "Choose category"}
                  </Text>
                  <Ionicons name="chevron-down" size={18} color={colors.muted} />
                </Pressable>
                <Field
                  label="Size / Length"
                  testID="edit-size-input"
                  value={editItem.size}
                  onChangeText={(v) => setEditItem({ ...editItem, size: v })}
                />
                <Field
                  label="Quantity"
                  testID="edit-qty-input"
                  value={String(editItem.quantity)}
                  onChangeText={(v) =>
                    setEditItem({ ...editItem, quantity: parseFloat(v.replace(/[^0-9.]/g, "")) || 0 })
                  }
                  keyboardType="decimal-pad"
                />
                <Field
                  label="Unit"
                  testID="edit-unit-input"
                  value={editItem.unit}
                  onChangeText={(v) => setEditItem({ ...editItem, unit: v })}
                />
                <Field
                  label="Minimum Stock"
                  testID="edit-min-input"
                  value={String(editItem.minimumStock)}
                  onChangeText={(v) =>
                    setEditItem({ ...editItem, minimumStock: parseFloat(v.replace(/[^0-9.]/g, "")) || 0 })
                  }
                  keyboardType="decimal-pad"
                />
                <PrimaryButton
                  title="Save Changes"
                  testID="edit-save-button"
                  onPress={saveEdit}
                  loading={updateItem.isPending}
                />
                <View style={{ height: spacing.base }} />
                <PrimaryButton
                  title="Delete Item"
                  testID="edit-delete-button"
                  variant="danger"
                  onPress={confirmDelete}
                  loading={removeItem.isPending}
                />
                <Pressable style={styles.cancel} onPress={() => setEditItem(null)} testID="edit-cancel-button">
                  <Text style={styles.cancelText}>Cancel</Text>
                </Pressable>
              </KeyboardAwareScrollView>
            ) : null}
          </View>
        </View>
      </Modal>

      <HistoryModal item={historyItem} onClose={() => setHistoryItem(null)} />

      <PinPromptModal
        visible={pinPromptOpen}
        title="Admin PIN required"
        description={
          "Enter admin PIN to export the selected inventory PDF."
        }
        onSuccess={() => {
          setPinPromptOpen(false);
          if (pinExportMode === "new-low") doNewLowExport();
          else doExport();
        }}
        onCancel={() => setPinPromptOpen(false)}
      />
    </View>
  );
}


function HistoryModal({ item, onClose }: { item: InventoryItem | null; onClose: () => void }) {
  const { colors } = useTheme();
  const styles = useStyles();
  const { data = [] } = useQuery<any[]>({
    queryKey: ["inventory-history", item?.id],
    queryFn: async () => await api.get<any[]>("/inventory-history/" + item!.id),
    enabled: !!item,
  });
  if (!item) return null;
  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.modalOverlay}>
        <View style={styles.modalCard}>
          <Text style={styles.modalTitle}>Item History</Text>
          <Text style={styles.historyName}>{item.name}</Text>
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

const useStyles = makeStyles((colors) => ({
  container: { flex: 1, backgroundColor: colors.surfaceSecondary },
  header: {
    backgroundColor: colors.surface,
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.base,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  searchWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    backgroundColor: colors.surfaceSecondary,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.base,
    marginTop: spacing.base,
  },
  searchInput: { flex: 1, paddingVertical: spacing.sm, color: colors.onSurface },
  smallBtn: {
    width: 36,
    height: 36,
    borderRadius: radius.sm,
    backgroundColor: colors.brandTertiary,
    alignItems: "center",
    justifyContent: "center",
  },
  historyName: {
    fontFamily: fontFamily.bold,
    fontSize: fontSize.lg,
    color: colors.onSurface,
    marginBottom: spacing.base,
  },
  historyRow: { paddingVertical: spacing.base, borderBottomWidth: 1, borderBottomColor: colors.border },
  historyType: { fontFamily: fontFamily.semibold, color: colors.onSurface },
  historyMeta: { fontSize: fontSize.sm, color: colors.muted, marginTop: spacing.xs },
  headerTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: spacing.base,
    gap: spacing.sm,
  },
  title: { fontFamily: fontFamily.bold, fontSize: fontSize.xxl, color: colors.onSurface },
  iconBtn: {
    width: 40,
    height: 40,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceSecondary,
    alignItems: "center",
    justifyContent: "center",
  },
  addBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    backgroundColor: colors.brandPrimary,
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    minHeight: 40,
  },
  addBtnText: { fontFamily: fontFamily.semibold, fontSize: fontSize.base, color: colors.onBrandPrimary },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  headerActionText: { fontFamily:fontFamily.semibold, fontSize:fontSize.sm, color:colors.brandPrimary },
  selectedRow: { borderWidth:2, borderColor:colors.brandPrimary },
  row: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    padding: spacing.lg,
    marginBottom: spacing.base,
    borderWidth: 1,
    borderColor: colors.border,
  },
  itemName: { fontFamily: fontFamily.semibold, fontSize: fontSize.lg, color: colors.onSurface },
  meta: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted },
  metaRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, marginTop: spacing.xs, flexWrap: "wrap" },
  qty: { fontFamily: fontFamily.monoMedium, fontSize: fontSize.base, color: colors.onSurfaceSecondary },
  qtyLow: { color: colors.warning },
  lowBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    backgroundColor: colors.warning,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radius.sm,
  },
  lowText: { fontFamily: fontFamily.bold, fontSize: 10, color: colors.onWarning },
  stepper: { flexDirection: "row", gap: spacing.sm, alignItems: "center" },
  stepBtn: {
    width: 40,
    height: 40,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceTertiary,
    alignItems: "center",
    justifyContent: "center",
  },
  modalOverlay: { flex: 1, backgroundColor: "rgba(15,23,42,0.4)", justifyContent: "flex-end" },
  modalCard: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    padding: spacing.lg,
    maxHeight: "85%",
  },
  modalHandle: {
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.borderStrong,
    alignSelf: "center",
    marginBottom: spacing.base,
  },
  fieldLabel: { fontFamily: fontFamily.medium, fontSize: fontSize.sm, color: colors.muted, marginBottom: spacing.xs },
  categorySelectButton: { minHeight: 48, borderWidth: 1, borderRadius: radius.md, paddingHorizontal: spacing.md, flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: spacing.md },
  categoryOption: { minHeight: 50, paddingVertical: spacing.md, flexDirection: "row", alignItems: "center", justifyContent: "space-between", borderBottomWidth: 1 },
  modalTitle: {
    fontFamily: fontFamily.bold,
    fontSize: fontSize.xl,
    color: colors.onSurface,
    marginBottom: spacing.lg,
  },
  cancel: { alignItems: "center", paddingVertical: spacing.base, marginTop: spacing.sm },
  cancelText: { fontFamily: fontFamily.semibold, fontSize: fontSize.base, color: colors.muted },
}));
