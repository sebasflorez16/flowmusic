/** Tipos de la vista TV. */

export interface QueueItem {
  id: number
  playlist_item: {
    youtube_id: string
    title: string
    artist: string
    thumbnail_url: string
    duration_seconds: number
  }
  table_number: number | null
  status: string
  position: number
  started_at: string | null
}

export interface DisplayMessage {
  id: number
  text: string
  message_type: string
}

export interface TVSnapshot {
  bar_name: string
  playing: QueueItem | null
  queue: QueueItem[]
  messages: DisplayMessage[]
  access?: {
    blocked?: boolean
    access_status?: string
    days_until_due?: number | null
    next_billing_date?: string | null
    subscription_status?: string
    enforced?: boolean
  } | null
}

