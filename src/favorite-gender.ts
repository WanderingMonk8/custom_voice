export function favoriteGenderOptions(gender: 'male' | 'female' | 'unknown'): Array<{ value: string; label: string; disabled?: boolean }> {
  return [
    ...(gender === 'unknown' ? [{ value: '', label: 'Choose gender', disabled: true }] : []),
    { value: 'female', label: 'Female' },
    { value: 'male', label: 'Male' },
  ]
}
