export interface User {
  id: string | number;
  username: string;
  email: string;
  role: 'superadmin' | 'admin' | 'user' | 'viewer' | 'tax_filer';
  approved?: number;
  full_name?: string | null;
  designation?: string | null;
  contact_number?: string | null;
  /** Staff only: may open Project Monitoring (set in User Management). */
  project_monitoring?: boolean;
  created_at: number;
  updated_at: number;
}

export interface LoginCredentials {
  username: string;
  password: string;
}

export interface AuthResponse {
  success: boolean;
  user?: User;
  token?: string;
  /** Marks this browser as one that has signed in to the account (not a credential). */
  device_token?: string;
  error?: string;
}
