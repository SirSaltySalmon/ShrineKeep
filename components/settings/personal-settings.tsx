"use client"

import { useState, useRef } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { NAME_MAX_LENGTH, PASSWORD_MIN_LENGTH, PASSWORD_MAX_LENGTH, PASSWORD_LENGTH_MESSAGE } from "@/lib/validation"
import { SHARING_LIMITS } from "@/lib/sharing/contracts"
import { Textarea } from "@/components/ui/textarea"
import TurnstileWidget, { type TurnstileWidgetRef } from "@/components/turnstile-widget"
import { uploadOwnedMedia } from "@/lib/media/upload-client"
import { User } from "lucide-react"

const AVATAR_MAX_BYTES = 2 * 1024 * 1024 // 2MB
const AVATAR_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"]
const AVATAR_SIZE = 256 // Output square size in pixels

/**
 * Crop image to center square and resize to AVATAR_SIZE, return as JPEG File.
 * Caller should use only the returned File for upload; original file is not used after this.
 */
function cropImageToSquare(file: File): Promise<File> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()

    const cleanup = () => {
      URL.revokeObjectURL(url)
      img.src = ""
    }

    img.onload = () => {
      const w = img.naturalWidth || img.width
      const h = img.naturalHeight || img.height
      const s = Math.floor(Math.min(w, h))
      const sx = Math.floor((w - s) / 2)
      const sy = Math.floor((h - s) / 2)

      const canvas = document.createElement("canvas")
      canvas.width = AVATAR_SIZE
      canvas.height = AVATAR_SIZE
      const ctx = canvas.getContext("2d")
      if (!ctx) {
        cleanup()
        reject(new Error("Canvas not supported"))
        return
      }
      ctx.drawImage(img, sx, sy, s, s, 0, 0, AVATAR_SIZE, AVATAR_SIZE)

      canvas.toBlob(
        (blob) => {
          cleanup()
          if (blob) {
            resolve(new File([blob], "avatar.jpg", { type: "image/jpeg" }))
          } else {
            reject(new Error("Failed to encode image"))
          }
        },
        "image/jpeg",
        0.88
      )
    }
    img.onerror = () => {
      cleanup()
      reject(new Error("Failed to load image"))
    }
    img.src = url
  })
}

export interface PersonalSettingsProps {
  aiWidgetVisible?: boolean
  /** Display name stored in public.users; also the public profile label. */
  displayName: string
  /** Current email (for display). */
  email: string
  /** True if user signed up with email/password (can change password). */
  isEmailProvider: boolean
  /** Current avatar URL (from public.users or provider). */
  avatarUrl: string | null
  /** Incremented when avatar changes; used to cache-bust the image URL. */
  avatarVersion?: number
  /** Current user id. Avatar uploads now infer owner from the session. */
  userId: string
  publicBio: string
  profileShareStyle: boolean
  publicFallbackLabel: string
  onDisplayNameChange: (value: string) => void
  onPublicBioChange: (value: string) => void
  onProfileShareStyleChange: (value: boolean) => void
  onSavePublicProfile: () => Promise<void>
  onCancelPublicProfile: () => void
  savingPublicProfile?: boolean
  savedPublicProfile?: boolean
  onAvatarChange: (url: string | null) => void
}

export function PersonalSettings({
  aiWidgetVisible = true,
  displayName,
  email,
  isEmailProvider,
  avatarUrl,
  avatarVersion,
  userId,
  publicBio,
  profileShareStyle,
  publicFallbackLabel,
  onDisplayNameChange,
  onPublicBioChange,
  onProfileShareStyleChange,
  onSavePublicProfile,
  onCancelPublicProfile,
  savingPublicProfile = false,
  savedPublicProfile = false,
  onAvatarChange,
}: PersonalSettingsProps) {
  void userId
  const avatarInputRef = useRef<HTMLInputElement>(null)

  const [avatarUploading, setAvatarUploading] = useState(false)
  const [avatarError, setAvatarError] = useState<string | null>(null)

  const [currentPassword, setCurrentPassword] = useState("")
  const [newPassword, setNewPassword] = useState("")
  const [confirmPassword, setConfirmPassword] = useState("")
  const [passwordLoading, setPasswordLoading] = useState(false)
  const [passwordError, setPasswordError] = useState<string | null>(null)
  const [passwordSuccess, setPasswordSuccess] = useState(false)
  const [captchaToken, setCaptchaToken] = useState<string | null>(null)
  const turnstileRef = useRef<TurnstileWidgetRef>(null)

  const router = useRouter()
  const [widgetVisible, setWidgetVisible] = useState(aiWidgetVisible)
  const [savingAi, setSavingAi] = useState(false)
  const [aiError, setAiError] = useState<string | null>(null)
  const [restartOpen, setRestartOpen] = useState(false)

  const saveAiPreferences = async (visible: boolean, restart = false) => {
    setSavingAi(true)
    setAiError(null)
    try {
      const response = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ai_widget_visible: visible, restart_ai_tutorial: restart }),
      })
      if (!response.ok) throw new Error("Could not save AI preferences. Please try again.")
      setWidgetVisible(visible)
      setRestartOpen(false)
      if (restart) router.push("/dashboard")
      router.refresh()
    } catch (error) {
      setAiError(error instanceof Error ? error.message : "Could not save AI preferences.")
    } finally {
      setSavingAi(false)
    }
  }

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault()
    setPasswordError(null)
    setPasswordSuccess(false)
    if (newPassword !== confirmPassword) {
      setPasswordError("New passwords do not match.")
      return
    }
    if (newPassword.length < PASSWORD_MIN_LENGTH || newPassword.length > PASSWORD_MAX_LENGTH) {
      setPasswordError(PASSWORD_LENGTH_MESSAGE)
      return
    }
    if (!captchaToken) {
      setPasswordError("Please complete the captcha verification.")
      return
    }
    setPasswordLoading(true)
    try {
      const res = await fetch("/api/auth/password/change", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          currentPassword,
          newPassword,
          captchaToken,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setPasswordError(data?.error ?? "Failed to update password.")
        setCaptchaToken(null)
        turnstileRef.current?.reset()
        setPasswordLoading(false)
        return
      }
      setPasswordSuccess(true)
      setCurrentPassword("")
      setNewPassword("")
      setConfirmPassword("")
      setCaptchaToken(null)
      turnstileRef.current?.reset()
      setTimeout(() => setPasswordSuccess(false), 3000)
    } catch {
      setPasswordError("Something went wrong. Please try again.")
    } finally {
      setPasswordLoading(false)
    }
  }

  const handleAvatarFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    e.target.value = ""
    setAvatarError(null)
    if (!AVATAR_TYPES.includes(file.type)) {
      setAvatarError("Please choose a JPEG, PNG, GIF, or WebP image.")
      return
    }
    if (file.size > AVATAR_MAX_BYTES) {
      setAvatarError("Image must be 2 MB or smaller.")
      return
    }
    setAvatarUploading(true)
    try {
      const croppedFile = await cropImageToSquare(file)
      const uploaded = await uploadOwnedMedia(croppedFile, "avatar")
      if (!uploaded.publicUrl) {
        setAvatarError("Failed to save avatar.")
        setAvatarUploading(false)
        return
      }
      onAvatarChange(uploaded.publicUrl)
    } catch {
      setAvatarError("Something went wrong. Please try again.")
    } finally {
      setAvatarUploading(false)
    }
  }

  const handleRemoveAvatar = async () => {
    setAvatarError(null)
    setAvatarUploading(true)
    try {
      const res = await fetch("/api/users/me/avatar", { method: "DELETE" })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        setAvatarError(data?.error ?? "Failed to remove avatar.")
        setAvatarUploading(false)
        return
      }
      onAvatarChange(null)
    } catch {
      setAvatarError("Something went wrong. Please try again.")
    } finally {
      setAvatarUploading(false)
    }
  }

  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <h3 className="text-fluid-lg font-semibold">AI widget and tutorial</h3>
        <div className="flex items-center justify-between gap-4">
          <div className="space-y-1">
            <Label htmlFor="ai-widget-visible">Show the “Use AI with ShrineKeep” widget</Label>
            <p className="text-fluid-sm text-muted-foreground">
              Show the widget on your Dashboard and Wishlist. An active tutorial stays visible until you finish or skip
              it.
            </p>
          </div>
          <Switch
            id="ai-widget-visible"
            checked={widgetVisible}
            disabled={savingAi}
            onCheckedChange={(value) => void saveAiPreferences(value)}
          />
        </div>
        <p className="text-fluid-sm text-muted-foreground">
          Replay the guided tutorial anytime. Restarting also shows the widget again.
        </p>
        <Button
          type="button"
          variant="outline"
          disabled={savingAi}
          onClick={() => {
            setAiError(null)
            setRestartOpen(true)
          }}
        >
          Restart tutorial
        </Button>
        {aiError && !restartOpen && (
          <p role="alert" className="text-fluid-sm text-destructive">
            {aiError}
          </p>
        )}
        <Dialog
          open={restartOpen}
          onOpenChange={(value) => {
            if (!savingAi) setRestartOpen(value)
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Restart the AI tutorial?</DialogTitle>
              <DialogDescription>
                The tutorial will start from the beginning on your Dashboard, and the AI widget will be visible again.
                Your existing boxes and items will stay as they are.
              </DialogDescription>
            </DialogHeader>
            {aiError && (
              <p role="alert" className="text-fluid-sm text-destructive">
                {aiError}
              </p>
            )}
            <DialogFooter>
              <Button variant="outline" disabled={savingAi} onClick={() => setRestartOpen(false)}>
                Cancel
              </Button>
              <Button disabled={savingAi} onClick={() => void saveAiPreferences(true, true)}>
                {savingAi ? "Saving…" : "Restart tutorial"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
      <div>
        <h3 className="text-fluid-lg mb-2 font-semibold">Profile photo</h3>
        {isEmailProvider ? (
          <>
            <p className="text-fluid-sm mb-4 text-muted-foreground">
              Upload an image to use as your avatar (JPEG, PNG, GIF, or WebP, max 2 MB). It will be automatically
              cropped.
            </p>
            <div className="flex flex-wrap items-center gap-4">
              <div className="sk-outline flex h-20 w-20 shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted">
                {avatarUrl ? (
                  <img
                    src={avatarVersion != null ? `${avatarUrl}?v=${avatarVersion}` : avatarUrl}
                    alt="Avatar"
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <User className="h-10 w-10 text-muted-foreground" />
                )}
              </div>
              <div className="flex flex-col gap-2">
                <input
                  ref={avatarInputRef}
                  type="file"
                  accept={AVATAR_TYPES.join(",")}
                  onChange={handleAvatarFile}
                  className="hidden"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={avatarUploading}
                  onClick={() => avatarInputRef.current?.click()}
                >
                  {avatarUploading ? "Uploading…" : avatarUrl ? "Change photo" : "Upload photo"}
                </Button>
                {avatarUrl && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground"
                    disabled={avatarUploading}
                    onClick={handleRemoveAvatar}
                  >
                    Remove photo
                  </Button>
                )}
              </div>
            </div>
            {avatarError && <p className="text-fluid-sm mt-2 text-destructive">{avatarError}</p>}
          </>
        ) : (
          <>
            <p className="text-fluid-sm mb-4 text-muted-foreground">
              The avatar is provided by your sign-in account (e.g. Google) and cannot be changed here.
            </p>
            <div className="flex flex-wrap items-center gap-4">
              <div className="sk-outline flex h-20 w-20 shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted">
                {avatarUrl ? (
                  <img
                    src={avatarVersion != null ? `${avatarUrl}?v=${avatarVersion}` : avatarUrl}
                    alt="Avatar"
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <User className="h-10 w-10 text-muted-foreground" />
                )}
              </div>
            </div>
          </>
        )}
      </div>

      <div>
        <h3 className="text-fluid-lg mb-2 font-semibold">Public profile</h3>
        <p className="text-fluid-sm mb-4 text-muted-foreground">
          Your display name and bio are what other people see on your profile. Signing in with Google uses that account
          name unless you change it here.
        </p>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="display-name">Display name</Label>
            <Input
              id="display-name"
              type="text"
              value={displayName}
              onChange={(e) => onDisplayNameChange(e.target.value)}
              placeholder={publicFallbackLabel}
              className="max-w-sm"
              maxLength={NAME_MAX_LENGTH}
            />
            <p className="text-fluid-xs text-muted-foreground">Leave blank to show {publicFallbackLabel}.</p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="public-bio">Bio</Label>
            <Textarea
              id="public-bio"
              value={publicBio}
              onChange={(e) => onPublicBioChange(e.target.value)}
              maxLength={SHARING_LIMITS.bioCharacters}
              className="max-w-xl"
            />
            <p className="text-fluid-xs text-muted-foreground">
              Plain text, {SHARING_LIMITS.bioCharacters} characters or fewer. Shown as written, not as HTML or Markdown.
            </p>
          </div>
          <div className="flex max-w-xl items-center justify-between gap-4">
            <div className="min-w-0 space-y-0.5">
              <Label htmlFor="profile-share-style">Share my theme on my public profile</Label>
              <p className="text-fluid-xs text-muted-foreground">
                Visitors see your colors and fonts on your profile when this is on.
              </p>
            </div>
            <Switch id="profile-share-style" checked={profileShareStyle} onCheckedChange={onProfileShareStyleChange} />
          </div>
          <div className="flex flex-wrap gap-2">
            {savedPublicProfile && (
              <span className="text-fluid-sm self-center text-muted-foreground">Public profile saved.</span>
            )}
            <Button type="button" variant="outline" onClick={onCancelPublicProfile} disabled={savingPublicProfile}>
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => {
                void onSavePublicProfile().catch((err: unknown) => {
                  alert(err instanceof Error ? err.message : "Failed to save public profile. Please try again.")
                })
              }}
              disabled={savingPublicProfile}
            >
              {savingPublicProfile ? "Saving..." : "Save public profile"}
            </Button>
          </div>
        </div>
      </div>

      {isEmailProvider && (
        <>
          <div>
            <h3 className="text-fluid-lg mb-2 font-semibold">Change password</h3>
            <p className="text-fluid-sm mb-4 text-muted-foreground">
              Enter your current password and choose a new one. Complete the captcha to continue.
            </p>
            <form onSubmit={handleChangePassword} className="max-w-sm space-y-3">
              <div className="space-y-2">
                <Label htmlFor="current-password">Current password</Label>
                <Input
                  id="current-password"
                  type="password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  required
                  autoComplete="current-password"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="new-password">New password</Label>
                <Input
                  id="new-password"
                  type="password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  required
                  minLength={PASSWORD_MIN_LENGTH}
                  maxLength={PASSWORD_MAX_LENGTH}
                  autoComplete="new-password"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="confirm-password">Confirm new password</Label>
                <Input
                  id="confirm-password"
                  type="password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  required
                  minLength={PASSWORD_MIN_LENGTH}
                  maxLength={PASSWORD_MAX_LENGTH}
                  autoComplete="new-password"
                />
              </div>
              <div className="flex justify-start space-y-2">
                <TurnstileWidget ref={turnstileRef} onSuccess={setCaptchaToken} />
              </div>
              {passwordError && (
                <div className="form-error-message space-y-1">
                  <p className="text-fluid-sm text-destructive">{passwordError}</p>
                  {passwordError !== "Please complete the captcha verification." && (
                    <p className="text-fluid-xs text-muted-foreground">Complete the captcha again to try again.</p>
                  )}
                </div>
              )}
              {passwordSuccess && <p className="text-fluid-sm text-green-600 dark:text-green-400">Password updated.</p>}
              <Button type="submit" disabled={passwordLoading || !captchaToken}>
                {passwordLoading ? "Updating…" : "Update password"}
              </Button>
            </form>
          </div>
        </>
      )}

      {!isEmailProvider && (
        <div>
          <h3 className="text-fluid-lg mb-2 font-semibold">Account</h3>
          <p className="text-fluid-sm text-muted-foreground">
            You signed in with a provider (e.g. Google). Password and email are managed by that account. Current email:{" "}
            {email}
          </p>
        </div>
      )}
    </div>
  )
}
