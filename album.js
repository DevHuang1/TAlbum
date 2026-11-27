"use strict";

const samples = [
  { id: "lakeside", title: "An afternoon on the lake", category: "Outdoors", alt: "A small boat on a turquoise lake ringed by mountains" },
  { id: "coffee", title: "Coffee for three", category: "Everyday", alt: "Three people holding coffee cups together" },
  { id: "city", title: "City after hours", category: "City", alt: "Traffic at dusk between tall buildings" },
  { id: "forest", title: "Where the water stills", category: "Outdoors", alt: "Evergreens reflected in a still, narrow lake between mountains" },
  { id: "cabin", title: "The cabin at the water’s edge", category: "Outdoors", alt: "A wooden cabin on a lake beneath cloud-covered peaks" },
  { id: "sunrise", title: "First light", category: "Outdoors", alt: "Sun rising over a misty field" },
  { id: "kitchen", title: "A quiet morning at home", category: "Everyday", alt: "A sunlit kitchen with pendant lamps over the counter" },
  { id: "summit", title: "The long view", category: "Outdoors", alt: "A wide mountain valley beneath scattered clouds" },
  { id: "stars", title: "Under a thousand stars", category: "Outdoors", alt: "The Milky Way over a dark mountain ridge" },
].map(photo => ({ ...photo, src: "assets/" + photo.id + ".jpg" }));

const get = id => document.getElementById(id);
const gallery = get("gallery");
const search = get("search");
const collectionTitle = get("collection-title");
const filters = document.querySelector(".filters");
const filterButtons = [...filters.querySelectorAll("button")];
const scopeLinks = document.querySelectorAll("[data-scope]");
const coverPhoto = get("cover-photo");
const coverImage = coverPhoto.querySelector("img");
const coverButtons = [...document.querySelectorAll("[data-cover-id]")];
const viewer = get("viewer");
const viewerImage = get("viewer-image");
const removeButton = get("remove-photo");
const addButton = document.querySelector("[data-add]");
const addDialog = get("add-dialog");
const addForm = get("add-form");
const fileInput = get("file-input");
const dropZone = get("drop-zone");
const uploadSubmit = get("upload-submit");
const uploadCategory = get("upload-category");
const importButton = get("import-browser-photos");
const collectionFilter = get("collection-filter");
const collectionDialog = get("collection-dialog");
const collectionForm = get("collection-form");
const collectionNameInput = get("collection-name");
const collectionSubmit = get("collection-submit");
const loginScreen = get("login-screen");
const loginForm = get("login-form");
const loginUsername = get("login-username");
const loginPassword = get("login-password");
const loginError = get("login-error");
const loginSubmit = get("login-submit");
const logoutButton = get("logout-button");
const coverSection = document.querySelector(".cover");
const collectionSection = get("collection");
const pageParams = new URLSearchParams(location.search);
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
const easing = "cubic-bezier(.22, 1, .36, 1)";
const supportedTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"]);
const maxPhotoSize = 20 * 1024 ** 2;
const maxBatchSize = 50 * 1024 ** 2;
const maxBatchCount = 10;
const starterCollections = ["Everyday", "Outdoors", "City"];

let scope = "all";
let category = "";
let collectionNames = [...starterCollections];
let ownPhotos = [];
let visiblePhotos = [];
let coverIndex = samples.findIndex(photo => photo.id === "forest");
let coverAnimation;
let viewerPhotos = [];
let viewerIndex = 0;
let viewerAnimation;
let selectedFiles = [];
let saving = false;
let savingCollection = false;
let noticeTimer;
let databasePromise;
let config;
let browserPhotos = [];

function openDatabase() {
  if (!databasePromise) {
    databasePromise = new Promise((resolve, reject) => {
      const request = indexedDB.open("field-notes-album", 2);
      request.onupgradeneeded = event => {
        if (event.oldVersion < 1) request.result.createObjectStore("photos", { keyPath: "id" });
        if (event.oldVersion < 2) request.result.createObjectStore("collections", { keyPath: "key" });
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => {
          request.result.close();
          databasePromise = undefined;
        };
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
    }).catch(error => {
      databasePromise = undefined;
      throw error;
    });
  }
  return databasePromise;
}

async function useAlbumStore(storeName, mode, operation) {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, mode);
    const request = operation(transaction.objectStore(storeName));
    transaction.oncomplete = () => resolve(request?.result);
    transaction.onabort = () => reject(transaction.error ?? new Error("Album storage is unavailable."));
  });
}

function localPhoto(record) {
  return {
    id: record.id,
    title: record.title,
    category: record.category,
    alt: "",
    own: true,
    src: URL.createObjectURL(record.blob),
  };
}

function serverPhoto(record) {
  return {
    id: record.id,
    title: record.title,
    category: record.category,
    addedAt: Date.parse(record.added_at),
    alt: "",
    own: true,
    src: "/api/photos/" + record.id,
  };
}

async function api(path, options) {
  const response = await fetch(path, options);
  if (response.status === 204) return;
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const fallback = response.status === 413 ? "Upload up to 50 MB at a time." : "The album server is unavailable. Try again.";
    throw new Error(data?.error || fallback);
  }
  return data;
}

function updateCollectionOptions() {
  const selectedUpload = uploadCategory.value;
  collectionFilter.replaceChildren(new Option("All my photos", ""),
    ...collectionNames.map(name => new Option(name, name)));
  uploadCategory.replaceChildren(...collectionNames.map(name => new Option(name, name)));
  collectionFilter.value = collectionNames.includes(category) ? category : "";
  if (collectionNames.includes(selectedUpload)) uploadCategory.value = selectedUpload;
}

async function saveCollection(name) {
  const key = name.toLowerCase();
  const existing = collectionNames.find(collection => collection.toLowerCase() === key);
  if (existing) return existing;
  let savedName = name;
  if (config.browserOnly) {
    try {
      await useAlbumStore("collections", "readwrite", store => store.add({ key, name }));
    } catch (error) {
      if (error.name !== "ConstraintError") throw error;
      savedName = (await useAlbumStore("collections", "readonly", store => store.get(key))).name;
    }
  } else {
    const result = await api("/api/collections", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    savedName = result.name;
  }
  collectionNames = [...new Set([...collectionNames, savedName])];
  updateCollectionOptions();
  return savedName;
}

async function uploadRecords(records) {
  const form = new FormData();
  form.set("metadata", JSON.stringify(records.map(({ blob, ...details }) => details)));
  records.forEach(record => form.append("photos", record.blob, record.blob.name || record.title));
  const saved = await api("/api/photos", { method: "POST", body: form });
  const updated = new Set(saved.map(photo => photo.id));
  ownPhotos = [...saved.map(serverPhoto), ...ownPhotos.filter(photo => !updated.has(photo.id))];
  ownPhotos.sort((left, right) => right.addedAt - left.addedAt || left.id.localeCompare(right.id));
}

function getImportablePhotos() {
  const existingIds = new Set(ownPhotos.map(photo => photo.id));
  return browserPhotos.filter(photo => !existingIds.has(photo.id));
}

function positionIndicator() {
  if (filters.hidden) return;
  const active = filterButtons.find(button => button.dataset.category === category) ?? filterButtons[0];
  filters.style.setProperty("--indicator-left", active.offsetLeft + "px");
  filters.style.setProperty("--indicator-width", active.offsetWidth + "px");
}

function animateCards() {
  if (reduceMotion.matches) return;
  [...gallery.children].slice(0, 12).forEach((card, index) => {
    card.animate(
      [{ opacity: .5, transform: "translateY(8px)" }, { opacity: 1, transform: "translateY(0)" }],
      { duration: 350, delay: index * 19, easing },
    );
  });
}

function renderGallery(animate = true) {
  const query = search.value.trim().toLocaleLowerCase();
  const photos = scope === "mine" ? ownPhotos : [...ownPhotos, ...samples];
  visiblePhotos = photos.filter(photo =>
    (!category || photo.category === category) &&
    [photo.title, photo.category, photo.alt].some(value => value.toLocaleLowerCase().includes(query)),
  );
  const cards = visiblePhotos.map((photo, index) => {
    const card = get("card-template").content.firstElementChild.cloneNode(true);
    const img = card.querySelector("img");
    img.src = photo.src;
    img.loading = index < 3 ? "eager" : "lazy";
    card.querySelector(".card-title").textContent = photo.title;
    card.querySelector(".card-category").textContent = photo.category;
    card.addEventListener("click", () => openViewer(visiblePhotos, index, card));
    return card;
  });
  gallery.replaceChildren(...cards);
  get("photo-count").textContent = visiblePhotos.length + (visiblePhotos.length === 1 ? " photo" : " photos");
  get("empty").hidden = cards.length > 0;
  if (!cards.length) {
    const awaitingPhotos = scope === "mine" && !query && (category !== "" || ownPhotos.length === 0);
    const action = get("empty-action");
    if (awaitingPhotos) {
      get("empty-title").textContent = category || "Your album starts here";
      get("empty-message").textContent = config?.canUpload ? "Add photos to this collection." : "No photos here yet.";
      action.hidden = !config?.canUpload;
      action.textContent = config?.canUpload ? "Add photos" : "";
      action.onclick = config?.canUpload ? openUpload : null;
    } else {
      get("empty-title").textContent = "No matching photos";
      get("empty-message").textContent = "Try a different search or collection.";
      action.hidden = false;
      action.textContent = "Clear filters";
      action.onclick = clearFilters;
    }
  }
  if (animate) animateCards();
}

function setCategory(value) {
  category = value;
  collectionFilter.value = collectionNames.includes(category) ? category : "";
  filterButtons.forEach(button => button.setAttribute("aria-pressed", button.dataset.category === category));
  positionIndicator();
}

function clearFilters() {
  search.value = "";
  setCategory("");
  renderGallery();
  search.focus();
}

function setScope(value, selectedCollection = "") {
  scope = value;
  get("my-collections").hidden = scope !== "mine";
  filters.hidden = scope === "mine";
  collectionTitle.textContent = scope === "mine" ? "My photos" : "The collection";
  document.querySelectorAll(".main-nav [data-scope]").forEach(link => {
    if (link.dataset.scope === scope) link.setAttribute("aria-current", "true");
    else link.removeAttribute("aria-current");
  });
  search.value = "";
  setCategory(selectedCollection);
  renderGallery();
}

function scrollToCollection() {
  collectionTitle.focus({ preventScroll: true });
  get("collection").scrollIntoView();
}

function notify(message) {
  const notice = get("notice");
  clearTimeout(noticeTimer);
  notice.textContent = message;
  notice.hidden = false;
  noticeTimer = setTimeout(() => { notice.hidden = true; }, 4000);
}

function selectCover(photoId) {
  const nextIndex = samples.findIndex(photo => photo.id === photoId);
  if (nextIndex === coverIndex) return;
  coverIndex = nextIndex;
  const photo = samples[coverIndex];
  coverImage.src = photo.src;
  coverImage.alt = photo.alt;
  get("cover-photo-title").textContent = photo.title;
  get("cover-photo-category").textContent = photo.category;
  coverPhoto.setAttribute("aria-label", "Open cover photo, " + photo.title);
  coverButtons.forEach(button => button.setAttribute("aria-pressed", button.dataset.coverId === photoId));
  coverAnimation?.cancel();
  if (!reduceMotion.matches) {
    coverAnimation = coverImage.animate([{ opacity: .42 }, { opacity: 1 }], { duration: 400, easing });
  }
}

function renderViewer(direction = 0) {
  const photo = viewerPhotos[viewerIndex];
  viewerImage.src = photo.src;
  viewerImage.alt = photo.alt || photo.title;
  get("viewer-title").textContent = photo.title;
  get("viewer-category").textContent = photo.category;
  get("viewer-position").textContent = (viewerIndex + 1) + " of " + viewerPhotos.length;
  get("previous").disabled = viewerPhotos.length < 2;
  get("next").disabled = viewerPhotos.length < 2;
  removeButton.hidden = !photo.own || !config?.canUpload;
  if (removeButton.hidden && document.activeElement === removeButton) viewer.querySelector("[data-close]").focus();
  viewerAnimation?.cancel();
  if (direction && !reduceMotion.matches) {
    viewerAnimation = viewerImage.animate(
      [{ opacity: .35, transform: "translateX(" + direction * 18 + "px)" }, { opacity: 1, transform: "none" }],
      { duration: 340, easing },
    );
  }
}

function openViewer(photos, index, origin) {
  viewerPhotos = photos;
  viewerIndex = index;
  renderViewer();
  viewer.showModal();
  if (!reduceMotion.matches) {
    const source = origin.getBoundingClientRect();
    const bounds = viewer.getBoundingClientRect();
    viewer.style.transformOrigin = (source.left + source.width / 2 - bounds.left) + "px " +
      (source.top + source.height / 2 - bounds.top) + "px";
    viewer.animate(
      [{ opacity: .2, transform: "scale(.94)" }, { opacity: 1, transform: "scale(1)" }],
      { duration: 330, easing },
    );
  }
}

function stepViewer(direction) {
  if (viewerPhotos.length < 2) return;
  viewerIndex = (viewerIndex + direction + viewerPhotos.length) % viewerPhotos.length;
  renderViewer(direction);
}

function updateFileSelection(files) {
  if (!config?.canUpload || saving) return;
  const list = Array.from(files);
  if (!list.length) return;
  selectedFiles = list.map(file => ({ file, id: crypto.randomUUID() }));
  const unsupported = list.find(file => !supportedTypes.has(file.type) &&
    !(file.type === "" && /\.(jpe?g|png|webp|gif|avif)$/i.test(file.name)));
  const tooLarge = !config?.browserOnly && (list.length > maxBatchCount ||
    list.some(file => file.size > maxPhotoSize) ||
    list.reduce((size, file) => size + file.size, 0) > maxBatchSize);
  const validation = unsupported ? "Choose JPEG, PNG, WebP, GIF, or AVIF images." :
    tooLarge ? "Choose up to 10 photos, 20 MB each and 50 MB total." : "";
  get("file-summary").textContent = list.length === 1 ? list[0].name : list.length + " files selected";
  get("file-chooser-label").textContent = "Change selection";
  get("upload-error").textContent = validation;
  get("upload-error").hidden = !validation;
  uploadSubmit.disabled = Boolean(validation);
}

async function openUpload() {
  await configReady;
  if (!config?.canUpload) return;
  await photosReady;
  if (addDialog.open) return;
  addForm.reset();
  selectedFiles = [];
  const selected = category || pageParams.get("collection");
  uploadCategory.value = collectionNames.includes(selected) ? selected : starterCollections[0];
  get("file-summary").textContent = "Drop your photos here";
  get("file-chooser-label").textContent = "Choose files";
  get("upload-error").hidden = true;
  importButton.hidden = !getImportablePhotos().length;
  uploadSubmit.disabled = true;
  addDialog.showModal();
}

async function openCollectionEditor() {
  await configReady;
  if (config?.uploadUrl) {
    const destination = new URL(config.uploadUrl);
    destination.search = "?new-collection=1";
    location.assign(destination);
    return;
  }
  if (!config?.canUpload) {
    notify("Start the local Field Notes server to add collections.");
    return;
  }
  await photosReady;
  if (saving || collectionDialog.open) return;
  collectionForm.reset();
  get("collection-error").hidden = true;
  collectionDialog.showModal();
  collectionNameInput.focus();
}

async function submitCollection(event) {
  event.preventDefault();
  if (savingCollection) return;
  const errorLabel = get("collection-error");
  const name = collectionNameInput.value.normalize("NFC").trim();
  if (!name || [...name].length > 60 || /\p{Cc}/u.test(name)) {
    errorLabel.textContent = "Enter a collection name of up to 60 characters.";
    errorLabel.hidden = false;
    collectionNameInput.focus();
    return;
  }
  errorLabel.hidden = true;
  savingCollection = true;
  collectionSubmit.disabled = true;
  try {
    const savedName = await saveCollection(name);
    collectionDialog.close();
    if (addDialog.open) {
      uploadCategory.value = savedName;
    } else {
      setScope("mine", savedName);
      scrollToCollection();
    }
  } catch (error) {
    errorLabel.textContent = error.message || "The collection could not be saved.";
    errorLabel.hidden = false;
  } finally {
    savingCollection = false;
    collectionSubmit.disabled = false;
  }
}

async function verifyImage(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function saveUpload(event) {
  event.preventDefault();
  if (!config?.canUpload || saving || uploadSubmit.disabled || !selectedFiles.length) return;
  const uploadCategoryValue = uploadCategory.value;
  saving = true;
  uploadSubmit.disabled = true;
  fileInput.disabled = true;
  uploadCategory.disabled = true;
  importButton.disabled = true;
  uploadSubmit.textContent = "Saving photos…";
  get("upload-error").hidden = true;
  try {
    for (const { file } of selectedFiles) {
      try {
        await verifyImage(file);
      } catch {
        throw new Error("Could not open “" + file.name + "” as an image.");
      }
    }
    const records = selectedFiles.map(({ file, id }, index) => ({
      id,
      title: file.name.replace(/\.[^.]+$/, "").trim() || "Untitled photo",
      category: uploadCategoryValue,
      blob: file,
      addedAt: Date.now() + index,
    }));
    await photosReady;
    if (config.browserOnly) {
      await useAlbumStore("photos", "readwrite", store => records.forEach(record => store.add(record)));
      ownPhotos.unshift(...records.reverse().map(localPhoto));
    } else {
      await uploadRecords(records);
    }
    addDialog.close();
    setScope("mine", uploadCategoryValue);
    scrollToCollection();
    notify(records.length === 1 ? "Photo added." : records.length + " photos added.");
  } catch (error) {
    get("upload-error").textContent = error.message;
    get("upload-error").hidden = false;
  } finally {
    saving = false;
    uploadSubmit.disabled = false;
    fileInput.disabled = false;
    uploadCategory.disabled = false;
    importButton.disabled = false;
    uploadSubmit.textContent = "Add photos";
  }
}

async function importBrowserPhotos() {
  if (saving || !config?.canUpload || config.browserOnly) return;
  const candidates = getImportablePhotos();
  const records = candidates.filter(photo => photo.blob.size <= maxPhotoSize);
  const batches = [];
  let current = [];
  let size = 0;
  for (const photo of records) {
    if (current.length === maxBatchCount || size + photo.blob.size > maxBatchSize) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(photo);
    size += photo.blob.size;
  }
  if (current.length) batches.push(current);

  saving = true;
  importButton.disabled = true;
  importButton.textContent = "Importing photos…";
  get("upload-error").hidden = true;
  try {
    const names = new Map();
    for (const category of new Set(records.map(photo => photo.category))) {
      names.set(category, await saveCollection(category));
    }
    for (const batch of batches) {
      await uploadRecords(batch.map(photo => ({ ...photo, category: names.get(photo.category) })));
    }
    if (candidates.length !== records.length) {
      throw new Error(records.length ? "Smaller photos were imported. Photos over 20 MB remain in this browser." :
        "These photos exceed the 20 MB upload limit and remain in this browser.");
    }
    addDialog.close();
    setScope("mine");
    scrollToCollection();
    notify(records.length === 1 ? "Photo imported." : records.length + " photos imported.");
  } catch (error) {
    renderGallery(false);
    get("upload-error").textContent = error.message;
    get("upload-error").hidden = false;
  } finally {
    saving = false;
    importButton.disabled = false;
    importButton.hidden = !getImportablePhotos().length;
    importButton.textContent = "Import photos from this browser";
  }
}

scopeLinks.forEach(link => link.addEventListener("click", event => {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  event.preventDefault();
  setScope(link.dataset.scope);
  scrollToCollection();
}));

filterButtons.forEach(button => button.addEventListener("click", () => {
  setCategory(button.dataset.category);
  renderGallery();
}));
collectionFilter.addEventListener("change", () => {
  setCategory(collectionFilter.value);
  renderGallery();
});

search.addEventListener("input", () => renderGallery(false));
document.addEventListener("keydown", event => {
  const target = event.target;
  if (viewer.open && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
    event.preventDefault();
    stepViewer(event.key === "ArrowRight" ? 1 : -1);
  }
  if (event.key === "/" && !viewer.open && !addDialog.open && !collectionDialog.open && !event.metaKey && !event.ctrlKey &&
      !target.matches("input, textarea, select, [contenteditable]")) {
    event.preventDefault();
    search.focus();
  }
});

coverButtons.forEach(button => button.addEventListener("click", () => selectCover(button.dataset.coverId)));
coverPhoto.addEventListener("click", () => openViewer(samples, coverIndex, coverPhoto));
get("previous").addEventListener("click", () => stepViewer(-1));
get("next").addEventListener("click", () => stepViewer(1));
viewer.addEventListener("close", () => viewerImage.removeAttribute("src"));

removeButton.addEventListener("click", async () => {
  const photo = viewerPhotos[viewerIndex];
  if (!photo?.own || !confirm("Remove “" + photo.title + "” from this album?")) return;
  removeButton.disabled = true;
  try {
    if (config.browserOnly) {
      await useAlbumStore("photos", "readwrite", store => store.delete(photo.id));
      URL.revokeObjectURL(photo.src);
    } else {
      await api("/api/photos/" + photo.id, { method: "DELETE" });
    }
    ownPhotos = ownPhotos.filter(item => item.id !== photo.id);
    if (viewer.open) viewer.close();
    renderGallery();
    collectionTitle.focus({ preventScroll: true });
    notify("Photo removed.");
  } catch {
    if (viewer.open) alert("Could not remove the photo. Try again.");
    else notify("Could not remove the photo. Try again.");
  } finally {
    removeButton.disabled = false;
  }
});

addButton.addEventListener("click", openUpload);
get("new-collection").addEventListener("click", openCollectionEditor);
get("new-upload-collection").addEventListener("click", openCollectionEditor);
collectionForm.addEventListener("submit", submitCollection);
for (const dialog of [viewer, addDialog, collectionDialog]) {
  const close = () => {
    if ((dialog === addDialog && saving) || (dialog === collectionDialog && savingCollection)) return;
    dialog.close();
  };
  dialog.querySelector("[data-close]").addEventListener("click", close);
  dialog.addEventListener("click", event => {
    if (event.target !== dialog) return;
    const bounds = dialog.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX >= bounds.right ||
        event.clientY < bounds.top || event.clientY >= bounds.bottom) close();
  });
}
addDialog.addEventListener("cancel", event => {
  if (saving) event.preventDefault();
});
collectionDialog.addEventListener("cancel", event => {
  if (savingCollection) event.preventDefault();
});
fileInput.addEventListener("change", () => updateFileSelection(fileInput.files));
dropZone.addEventListener("dragover", event => {
  event.preventDefault();
  if (!saving) dropZone.setAttribute("data-dragging", "");
});
dropZone.addEventListener("dragleave", event => {
  if (!dropZone.contains(event.relatedTarget)) dropZone.removeAttribute("data-dragging");
});
dropZone.addEventListener("drop", event => {
  event.preventDefault();
  dropZone.removeAttribute("data-dragging");
  if (!saving) updateFileSelection(event.dataTransfer.files);
});
addForm.addEventListener("submit", saveUpload);
importButton.addEventListener("click", importBrowserPhotos);

async function loadAlbumData() {
  if (config.browserOnly) {
    const [records, storedCollections] = await Promise.all([
      useAlbumStore("photos", "readonly", store => store.getAll()),
      useAlbumStore("collections", "readonly", store => store.getAll()),
    ]);
    ownPhotos = records.sort((left, right) => right.addedAt - left.addedAt).map(localPhoto);
    collectionNames = [...new Set([...collectionNames, ...storedCollections.map(item => item.name)])];
  } else {
    const [records, names] = await Promise.all([api("/api/photos"), api("/api/collections")]);
    ownPhotos = records.map(serverPhoto);
    collectionNames = [...new Set([...collectionNames, ...names])];
    if (config.canUpload) {
      useAlbumStore("photos", "readonly", store => store.getAll()).then(records => {
        browserPhotos = records;
        importButton.hidden = !getImportablePhotos().length;
      }).catch(() => {});
    }
  }
  updateCollectionOptions();
  renderGallery(false);
}

function applyAuthView() {
  const locked = Boolean(config?.requiresAuth && !config.authenticated);
  loginScreen.hidden = !locked;
  collectionSection.hidden = locked;
  coverSection.hidden = locked || Boolean(config?.albumUrl);
  addButton.hidden = locked || !config?.canUpload;
  logoutButton.hidden = locked || !config?.requiresAuth;
  if (locked) {
    loginError.hidden = true;
    loginPassword.value = "";
    loginUsername.focus();
  }
}

loginForm.addEventListener("submit", async event => {
  event.preventDefault();
  loginError.hidden = true;
  loginSubmit.disabled = true;
  loginSubmit.textContent = "Signing in…";
  try {
    await api("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: loginUsername.value, password: loginPassword.value }),
    });
    config.authenticated = true;
    applyAuthView();
    await loadAlbumData();
    if (pageParams.get("new-collection") === "1") openCollectionEditor();
    else if (pageParams.get("add") === "1") openUpload();
  } catch (error) {
    loginError.textContent = error.message;
    loginError.hidden = false;
  } finally {
    loginSubmit.disabled = false;
    loginSubmit.textContent = "Sign in";
  }
});

logoutButton.addEventListener("click", async () => {
  try {
    await api("/api/logout", { method: "POST" });
  } catch {}
  config.authenticated = false;
  if (addDialog.open) addDialog.close();
  if (collectionDialog.open) collectionDialog.close();
  if (viewer.open) viewer.close();
  applyAuthView();
});

updateCollectionOptions();
positionIndicator();
requestAnimationFrame(() => filters.classList.add("is-ready"));
new ResizeObserver(positionIndicator).observe(filters);
renderGallery();
const configReady = (location.protocol === "file:" ?
  Promise.resolve({ canUpload: true, browserOnly: true }) : api("/api/config"))
  .then(settings => {
    config = settings;
    if (settings.browserOnly) get("storage-description").textContent = "Photos are saved in this browser.";
    if (settings.albumUrl) {
      get("album-link").href = settings.albumUrl;
      get("album-link").hidden = false;
      document.title = "Upload photos — Field Notes";
      setScope("mine");
    }
    applyAuthView();
  })
  .catch(() => {});

const photosReady = configReady.then(async () => {
  if (!config || (config.requiresAuth && !config.authenticated)) return;
  await loadAlbumData();
}).catch(() => notify("Saved photos are unavailable. Try reloading the album."));

if (pageParams.has("add") || pageParams.has("new-collection")) {
  configReady.then(() => {
    if (!config?.canUpload || (config.requiresAuth && !config.authenticated)) return;
    if (pageParams.get("new-collection") === "1") openCollectionEditor();
    else if (pageParams.get("add") === "1") openUpload();
  });
}
